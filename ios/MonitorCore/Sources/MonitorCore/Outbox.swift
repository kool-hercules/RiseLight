import Dispatch

/// Work for a system service that may take a minute to answer, or not answer at
/// all: iOS's notification service does so just after the phone started, and
/// some of its calls wait for the reply. Nobody waits for them here, and they
/// happen one after the other in the order they were sent, so taking down an old
/// warning can never take down a newer one with the same name.
public final class Outbox: Sendable {
    private let queue: DispatchQueue

    public init(label: String) {
        queue = DispatchQueue(label: label, qos: .userInitiated)
    }

    public func send(_ work: @escaping @Sendable () -> Void) {
        queue.async(execute: work)
    }

    /// Returns once everything sent so far has been handed over.
    public func emptied() async {
        await withCheckedContinuation { continuation in
            queue.async { continuation.resume() }
        }
    }
}
