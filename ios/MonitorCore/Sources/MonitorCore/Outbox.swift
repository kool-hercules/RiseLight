import Dispatch
import Foundation

/// Work for a system service that may take a minute to answer, or not answer at
/// all: iOS's notification service does so just after the phone started, and
/// some of its calls wait for the reply. Nobody waits for them here, and they
/// happen one after the other in the order they were sent, so taking down an old
/// warning can never take down a newer one with the same name.
public final class Outbox: @unchecked Sendable {
    private let queue: DispatchQueue
    /// How often each warning was posted. Only touched on the queue.
    private var posts: [String: Int] = [:]
    /// Warnings that are still to be taken down once more.
    private let repeats = DispatchGroup()

    public init(label: String) {
        queue = DispatchQueue(label: label, qos: .userInitiated)
    }

    public func send(_ work: @escaping @Sendable () -> Void) {
        queue.async(execute: work)
    }

    public func post(_ id: String, _ work: @escaping @Sendable () -> Void) {
        queue.async {
            self.posts[id, default: 0] += 1
            work()
        }
    }

    /// Takes warnings down, and `later` those that weren't posted again since
    /// once more: one that the service was still putting up when it was asked
    /// the first time would otherwise stay. The wait starts when the first call
    /// is through, however long that took.
    public func takeDown(
        _ ids: [String],
        againAfter delay: TimeInterval,
        _ work: @escaping @Sendable () -> Void,
        later: @escaping @Sendable ([String]) -> Void
    ) {
        repeats.enter()
        queue.async {
            work()
            let posted = ids.map { self.posts[$0] }
            self.queue.asyncAfter(deadline: .now() + delay) {
                let left = zip(ids, posted).filter { self.posts[$0] == $1 }.map(\.0)
                if !left.isEmpty { later(left) }
                self.repeats.leave()
            }
        }
    }

    /// Returns once everything sent so far has been handed over, also what is
    /// taken down once more.
    public func emptied() async {
        await withCheckedContinuation { continuation in
            queue.async { self.repeats.notify(queue: self.queue) { continuation.resume() } }
        }
    }
}
