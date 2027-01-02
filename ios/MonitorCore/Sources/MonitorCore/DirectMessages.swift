import Foundation

// What the phone, the iPad and the connection service say to each other about a
// direct stream (utils/connectionProtocol.ts, utils/direct/messages.ts).

/// What the connection service tells a phone. Anything else is ignored.
public enum LineMessage: Equatable {
    case welcome
    /// Only a hint: an iPad that lost power says nothing.
    /// `nursery`: the iPad is connected to the service. Nil if it didn't say.
    case presence(nursery: Bool? = nil, direct: Bool)
    case answer(session: String, sdp: String, grant: String)
    case refused(session: String, reason: String)
    case bye(session: String)

    public init?(_ text: String) {
        guard let object = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else { return nil }
        let session = object["session"] as? String
        switch (object["type"] as? String, session) {
        case ("welcome", _): self = .welcome
        case ("presence", _): self = .presence(nursery: object["nursery"] as? Bool, direct: object["direct"] as? Bool ?? false)
        case let ("answer", session?):
            guard let sdp = object["sdp"] as? String, let grant = object["grant"] as? String else { return nil }
            self = .answer(session: session, sdp: sdp, grant: grant)
        case let ("refused", session?): self = .refused(session: session, reason: object["reason"] as? String ?? "")
        case let ("bye", session?): self = .bye(session: session)
        default: return nil
        }
    }
}

public enum DirectMessage {
    public static func offer(session: String, sdp: String, grant: String) -> String {
        text(["type": "offer", "session": session, "sdp": sdp, "grant": grant])
    }

    public static func bye(session: String? = nil) -> String {
        var message = ["type": "bye"]
        message["session"] = session
        return text(message)
    }

    /// Direct streaming failed: call the iPad to LiveKit.
    public static let needLiveKit = text(["type": "need-livekit"])
    /// The phone is still there. The picture is the web view's, on a connection of its own.
    public static let here = text(["type": "here", "picture": false])
    public static func grant(_ grant: String) -> String { text(["type": "grant", "grant": grant]) }

    private static func text(_ message: [String: Any]) -> String {
        let data = try? JSONSerialization.data(withJSONObject: message, options: [.sortedKeys, .withoutEscapingSlashes])
        return data.map { String(decoding: $0, as: UTF8.self) } ?? "{}"
    }
}

/// The iPad says on the direct connection itself that it ends the stream.
public func isGoodbye(_ data: Data) -> Bool {
    (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["type"] as? String == "bye"
}

/// An iPad that streams the sound and the picture of one phone apart says so in
/// its answer (APART in utils/direct/messages.ts). One from before that would end
/// the sound for the picture, and the picture for the sound, for ever.
public enum StreamsApart {
    static let line = "a=x-riselight-apart"
    public static func isSaid(in sdp: String) -> Bool { sdp.components(separatedBy: "\r\n").contains(line) }
    public static func removed(from sdp: String) -> String {
        sdp.components(separatedBy: "\r\n").filter { $0 != line }.joined(separator: "\r\n")
    }
}

/// What our server answers to /connection-ticket and /direct-grant.
public enum DirectAnswer: Equatable {
    case ticket(url: URL, ticket: String, grant: String?, publicKey: String?)
    case grant(String, publicKey: String)
    /// Direct streaming is off for this family, or for its iPhone apps.
    case off
    /// 401, 403, 404, 410. What it means is for /media-token to say.
    case refused
    case failed
    /// No answer at all.
    case unreachable

    public init(status: Int, body: Data) {
        struct Payload: Decodable {
            let enabled: Bool
            let url: String?
            let ticket: String?
            let grant: String?
            let publicKey: String?
        }
        switch status {
        case 200:
            guard let payload = try? JSONDecoder().decode(Payload.self, from: body) else { self = .failed; return }
            if !payload.enabled {
                self = .off
            } else if let ticket = payload.ticket, let url = payload.url.flatMap(URL.init(string:)) {
                self = .ticket(url: url, ticket: ticket, grant: payload.grant, publicKey: payload.publicKey)
            } else if let grant = payload.grant, let publicKey = payload.publicKey {
                self = .grant(grant, publicKey: publicKey)
            } else {
                self = .failed
            }
        case 401, 403, 404, 410: self = .refused
        default: self = .failed
        }
    }
}
