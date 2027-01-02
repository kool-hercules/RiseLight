import Foundation

/// What the parent should do with a /media-token response.
public enum MediaTokenResult: Equatable {
    /// `nursery` is the room the token opens; nil from servers before nurseries
    /// could be chosen. `directInApp`: this app may also stream straight from the
    /// iPad on the home Wi-Fi.
    case token(token: String, wsUrl: String, nursery: TokenNursery?, directInApp: Bool = false)
    /// This family has no LiveKit: it watches on the home Wi-Fi alone, if `directInApp`.
    case homeOnly(nursery: TokenNursery, directInApp: Bool)
    /// 401/403: the device was revoked or is unknown. Final once `confirmingRefusal` has asked twice.
    case accessRemoved
    /// 410: the nursery was removed from the family, on purpose, while this
    /// device is still in it. Stop without an alarm, and never open another
    /// room instead. `name` is what it was called.
    case nurseryRemoved(name: String?)
    /// No answer at all, so most likely no reception: ask again soon.
    case unreachable
    /// Anything else (5xx, 429, garbage, a nursery that is no longer available,
    /// or a token for another room than the one asked for): retry with backoff.
    /// The drop alarm tells the parent if it doesn't recover.
    case retry

    /// `expecting` is the nursery the request named, if it named one.
    public init(status: Int, body: Data, expecting nurseryId: String? = nil) {
        switch status {
        case 200:
            struct Payload: Decodable {
                struct Nursery: Decodable { let id: String; let displayName: String }
                let homeOnly: Bool?
                let token: String?
                let wsUrl: String?
                let nursery: Nursery?
                let nurseryCount: Int?
                let directInApp: Bool?
            }
            guard let payload = try? JSONDecoder().decode(Payload.self, from: body),
                  // Never play another room under the chosen one's name.
                  nurseryId == nil || payload.nursery?.id == nurseryId else {
                self = .retry
                return
            }
            let nursery = payload.nursery.map {
                TokenNursery(id: $0.id, name: $0.displayName, isOnlyOne: (payload.nurseryCount ?? 1) <= 1)
            }
            if payload.homeOnly == true, let nursery {
                self = .homeOnly(nursery: nursery, directInApp: payload.directInApp == true)
            } else if let token = payload.token, !token.isEmpty, let wsUrl = payload.wsUrl {
                self = .token(token: token, wsUrl: wsUrl, nursery: nursery, directInApp: payload.directInApp == true)
            } else {
                self = .retry
            }
        case 401, 403:
            self = .accessRemoved
        case 410:
            struct Refusal: Decodable {
                let reason: String?
                let nurseryName: String?
            }
            let refusal = try? JSONDecoder().decode(Refusal.self, from: body)
            self = refusal?.reason == "nursery_removed" ? .nurseryRemoved(name: refusal?.nurseryName) : .retry
        default:
            self = .retry
        }
    }
}

/// How long after a refusal to ask once more, as the page does (CONFIRM_REFUSAL_MS).
public let confirmRefusalSeconds: Double = 5

/// One refusal may be a passing fault, and stopping for it would leave a parent
/// without sound. So it counts only if the next answer, a little later, is one too.
public func confirmingRefusal(
    _ ask: () async -> MediaTokenResult,
    wait: () async -> Void = { try? await Task.sleep(nanoseconds: UInt64(confirmRefusalSeconds * 1_000_000_000)) }
) async -> MediaTokenResult {
    let first = await ask()
    guard first == .accessRemoved else { return first }
    await wait()
    return await ask()
}

/// The room a media token opens.
public struct TokenNursery: Equatable {
    public let id: String
    public let name: String
    /// The parent can watch no other nursery, so alerts don't name this one.
    public let isOnlyOne: Bool

    public init(id: String, name: String, isOnlyOne: Bool) {
        self.id = id
        self.name = name
        self.isOnlyOne = isOnlyOne
    }
}

/// The /media-token request body. Without a nursery the server uses the
/// device's home one. `wasHomeOnly`: the family had no LiveKit, as far as this phone
/// knows. If it has now, the server tells its iPad too.
public func mediaTokenRequestBody(nurseryId: String?, wasHomeOnly: Bool = false) -> Data {
    var body: [String: Any] = ["purpose": "audio"]
    body["nurseryId"] = nurseryId
    if wasHomeOnly { body["wasHomeOnly"] = true }
    return (try? JSONSerialization.data(withJSONObject: body, options: .sortedKeys)) ?? Data(#"{"purpose":"audio"}"#.utf8)
}

/// Whether a LiveKit participant's metadata marks it as the nursery device.
/// The API puts `{"role":"monitor"}` in every token it issues to the nursery.
public func isNurseryMetadata(_ metadata: String?) -> Bool {
    guard let data = metadata?.data(using: .utf8),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
    return object["role"] as? String == "monitor"
}
