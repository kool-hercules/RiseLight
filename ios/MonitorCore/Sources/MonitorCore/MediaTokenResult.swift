import Foundation

/// What the parent should do with a /media-token response.
public enum MediaTokenResult: Equatable {
    case token(token: String, wsUrl: String)
    /// 401/403: the device was revoked or is unknown. Never retry.
    case accessRemoved
    /// Anything else (5xx, 429, garbage): retry with backoff.
    case retry

    public init(status: Int, body: Data) {
        switch status {
        case 200:
            struct Payload: Decodable { let token: String; let wsUrl: String }
            if let payload = try? JSONDecoder().decode(Payload.self, from: body), !payload.token.isEmpty {
                self = .token(token: payload.token, wsUrl: payload.wsUrl)
            } else {
                self = .retry
            }
        case 401, 403:
            self = .accessRemoved
        default:
            self = .retry
        }
    }
}

/// Whether a LiveKit participant's metadata marks it as the nursery device.
/// The API puts `{"role":"monitor"}` in every token it issues to the nursery.
public func isNurseryMetadata(_ metadata: String?) -> Bool {
    guard let data = metadata?.data(using: .utf8),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
    return object["role"] as? String == "monitor"
}
