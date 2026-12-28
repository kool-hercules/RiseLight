import Foundation
#if canImport(CryptoKit)
import CryptoKit
#endif

/// Our server's signed word about one device and one certificate. The phone
/// checks the iPad's itself, so whoever carries the messages can't put themselves
/// in the middle. The same rules as utils/direct/grant.ts.
public struct DirectGrant: Decodable, Equatable {
    /// GRANT_LIFETIME_MS in utils/connectionProtocol.ts.
    public static let longest: Double = 12 * 60 * 60_000

    public let aud: String
    public let kind: String
    public let nursery: String
    public let device: String
    public let session: String?
    public let fingerprint: String
    /// Milliseconds, by our server's clock.
    public let at: Double
    public let exp: Double

    /// What it says, unchecked: for this phone's own.
    public init?(reading text: String) {
        guard let payload = text.split(separator: ".").first, let data = Self.decode(String(payload)),
              let grant = try? JSONDecoder().decode(DirectGrant.self, from: data) else { return nil }
        self = grant
    }

    public typealias Verify = (_ publicKey: Data, _ signature: Data, _ content: Data) -> Bool

    /// Whether `text` lets the sender of `sdp` be this nursery, now.
    public static func vouches(_ text: String, forNursery nursery: String, sdp: String, publicKey: String, now: Double, verify: Verify) -> Bool {
        let parts = text.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 2, let key = decode(publicKey), let signature = decode(parts[1]),
              verify(key, signature, Data(parts[0].utf8)), let grant = DirectGrant(reading: text) else { return false }
        return grant.aud == "stream" && grant.kind == "nursery" && grant.nursery == nursery.lowercased() && grant.session == nil
            && fingerprint(in: sdp).map { $0 == grant.fingerprint } == true
            && grant.exp > now && grant.exp - grant.at <= longest
    }

    /// The certificate a description is for. Two different ones could hide one nobody approved.
    public static func fingerprint(in sdp: String) -> String? {
        let prefix = "a=fingerprint:"
        let found = Set(sdp.components(separatedBy: .newlines).filter { $0.lowercased().hasPrefix(prefix) }.map { line -> String? in
            let parts = line.dropFirst(prefix.count).split(separator: " ")
            guard parts.count == 2, parts[0].lowercased() == "sha-256" else { return nil }
            let bytes = parts[1].split(separator: ":", omittingEmptySubsequences: false)
            guard bytes.count == 32, bytes.allSatisfy({ $0.count == 2 && UInt8($0, radix: 16) != nil }) else { return nil }
            return parts[1].uppercased()
        })
        return found.count == 1 ? found.first ?? nil : nil
    }

    #if canImport(CryptoKit)
    /// ECDSA P-256 with SHA-256: the key as the raw point, the signature as r and s.
    public static func verifySignature(publicKey: Data, signature: Data, content: Data) -> Bool {
        guard let key = try? P256.Signing.PublicKey(x963Representation: publicKey),
              let signature = try? P256.Signing.ECDSASignature(rawRepresentation: signature) else { return false }
        return key.isValidSignature(signature, for: content)
    }
    #endif

    private static func decode(_ text: String) -> Data? {
        let plain = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        return Data(base64Encoded: plain + String(repeating: "=", count: (4 - plain.count % 4) % 4))
    }
}

/// Our server's time in milliseconds, whatever this phone's clock says. Whichever
/// clock has moved more counts, so neither setting the clock back nor sleep makes
/// a grant last longer.
public struct ServerClock: Equatable {
    private let at: Double
    private let wall: Date
    private let steady: TimeInterval

    public init(at: Double, wall: Date, steady: TimeInterval) {
        self.at = at
        self.wall = wall
        self.steady = steady
    }

    public func now(wall: Date, steady: TimeInterval) -> Double {
        at + max(wall.timeIntervalSince(self.wall), steady - self.steady) * 1000
    }
}
