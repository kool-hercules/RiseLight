import Foundation

/// How long one question to our server may take, from one try to the next: longer
/// after each that ran out, so that a server that is slow every time is heard too,
/// and the shortest again after an answer. Like createPatience in utils/inLimit.ts.
public struct AnswerPatience {
    static let limits: [TimeInterval] = [15, 30, 60]
    private var step = 0

    public init() {}

    public var limit: TimeInterval { Self.limits[step] }

    public mutating func answered() { step = 0 }

    /// `limit`: the one that ran out, as another question may have been asked meanwhile.
    public mutating func ranOut(after limit: TimeInterval) {
        step = max(step, min((Self.limits.firstIndex(of: limit) ?? 0) + 1, Self.limits.count - 1))
    }
}
