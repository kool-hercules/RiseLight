import Foundation

/// Keeps a direct stream inside the home: neither side offers, nor accepts, any
/// address but a private one. The same rules as utils/direct/localNetwork.ts.
public enum HomeAddresses {
    public static func isHome(_ address: String) -> Bool {
        if let parts = ipv4(address) {
            return parts[0] == 10 || (parts[0] == 192 && parts[1] == 168) || (parts[0] == 169 && parts[1] == 254)
                || (parts[0] == 172 && (16 ... 31).contains(parts[1]))
        }
        let name = address.lowercased()
        if name.contains(":") {
            // fc00::/7 (unique local) and fe80::/10 (link local).
            guard let first = name.split(separator: ":", omittingEmptySubsequences: false).first, first.count == 4, let word = UInt16(first, radix: 16) else { return false }
            return word & 0xFE00 == 0xFC00 || word & 0xFFC0 == 0xFE80
        }
        // A browser's stand-in for its address, which only the same network can look up.
        guard name.hasSuffix(".local") else { return false }
        let host = name.dropLast(".local".count)
        return !host.isEmpty && host.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }
    }

    /// The description with only home addresses left in it, and no others mentioned.
    public static func only(in sdp: String) -> String {
        sdp.components(separatedBy: "\r\n").compactMap { line -> String? in
            if line.hasPrefix("a=candidate:") { return address(ofCandidate: line).map(isHome) == true ? line : nil }
            if line.hasPrefix("c=IN ") { return "c=IN IP4 0.0.0.0" }
            if line.hasPrefix("a=rtcp:") { return "a=rtcp:9 IN IP4 0.0.0.0" }
            return line
        }.joined(separator: "\r\n")
    }

    public static func hasAny(in sdp: String) -> Bool { sdp.contains("\r\na=candidate:") }

    /// Where the other end listens, for asking iOS whether it lets this app reach
    /// it. Only an address itself: a `.local` name says nothing about that.
    public static func firstEndpoint(in sdp: String) -> (host: String, port: UInt16)? {
        for line in sdp.components(separatedBy: "\r\n") where line.hasPrefix("a=candidate:") {
            let parts = line.components(separatedBy: " ")
            guard parts.count > 5, parts[2].lowercased() == "udp", ipv4(parts[4]) != nil, isHome(parts[4]), let port = UInt16(parts[5]) else { continue }
            return (parts[4], port)
        }
        return nil
    }

    /// Whether the route in use stays at home. Two public IPv6 addresses do if
    /// they are on the same network: a `.local` name can stand for one.
    public static func staysHome(local: String?, remote: String?) -> Bool {
        guard let remote, !remote.isEmpty, !isHome(remote) else { return true }
        guard let network = network64(remote), let local else { return false }
        return network64(local) == network
    }

    // candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> ...
    private static func address(ofCandidate line: String) -> String? {
        let parts = line.components(separatedBy: " ")
        return parts.count > 7 && parts[7] == "host" ? parts[4] : nil
    }

    private static func ipv4(_ address: String) -> [Int]? {
        let parts = address.split(separator: ".", omittingEmptySubsequences: false).map { Int($0) }
        guard parts.count == 4, parts.allSatisfy({ $0.map { (0 ... 255).contains($0) } ?? false }) else { return nil }
        return parts.compactMap { $0 }
    }

    private static func network64(_ address: String) -> [UInt16]? {
        guard address.contains(":") else { return nil }
        let halves = address.lowercased().components(separatedBy: "::")
        guard halves.count <= 2 else { return nil }
        let words = { (text: String) in text.isEmpty ? [] : text.components(separatedBy: ":").map { UInt16($0, radix: 16) ?? 0 } }
        let left = words(halves[0])
        guard halves.count == 2 else { return left.count == 8 ? Array(left.prefix(4)) : nil }
        let right = words(halves[1])
        return Array((left + Array(repeating: 0, count: max(0, 8 - left.count - right.count)) + right).prefix(4))
    }
}
