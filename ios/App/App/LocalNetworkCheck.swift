import Foundation
import Network

/// Whether iOS lets this app reach devices on the home network. It asks the parent
/// once, and there is no way to look the answer up: only trying to reach a home
/// address tells. Without it no direct stream can work.
@MainActor
final class LocalNetworkCheck {
    /// Only once iOS has said either.
    var onAnswer: ((_ isBlocked: Bool) -> Void)?
    /// Keeps the question open until iOS has an answer, for a family that has no other way.
    var waitsForAnswer = false
    private var connection: NWConnection?
    private var giveUp: Task<Void, Never>?

    /// `host` is the iPad's address. Nothing is sent to it. While iOS's question is
    /// on the screen this counts as blocked, and it changes with the parent's tap.
    func look(at host: String, port: UInt16) {
        stop()
        guard let port = NWEndpoint.Port(rawValue: port) else { return }
        let connection = NWConnection(host: NWEndpoint.Host(host), port: port, using: .udp)
        self.connection = connection
        connection.stateUpdateHandler = { [weak self, weak connection] state in
            let isDenied = connection?.currentPath?.unsatisfiedReason == .localNetworkDenied
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self, let connection, self.connection === connection else { return }
                    switch state {
                    case .ready:
                        self.onAnswer?(false)
                        self.stop()
                    case .waiting where isDenied:
                        if self.waitsForAnswer { self.giveUp?.cancel() }
                        self.onAnswer?(true)
                    default:
                        break
                    }
                }
            }
        }
        connection.start(queue: .global(qos: .utility))
        giveUp = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 60_000_000_000)
            if !Task.isCancelled { self?.stop() }
        }
    }

    func stop() {
        giveUp?.cancel()
        connection?.cancel()
        connection = nil
    }
}
