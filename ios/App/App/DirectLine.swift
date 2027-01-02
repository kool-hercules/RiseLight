import Foundation
import LiveKitWebRTC
import MonitorCore

/// This phone's certificate for one room, and what our server said about it.
/// Like createIdentity in utils/direct/grant.ts.
@MainActor
final class DirectIdentity {
    struct Granted {
        let certificate: LKRTCCertificate
        let grant: String
        let publicKey: String
        fileprivate let clock: ServerClock
        fileprivate let at: Double
        fileprivate let exp: Double

        /// Our server's time.
        var now: Double { clock.now(wall: Date(), steady: ProcessInfo.processInfo.systemUptime) }
    }

    enum Problem: Error { case off, unavailable }

    /// Older than this, a new one is asked for; one lasts 12 hours.
    private static let freshFor: Double = 4 * 60 * 60_000
    private static var certificate: Task<DirectEngine.Certificate?, Never>?

    private let account: MonitorAccount
    private let nurseryId: String
    private var known: Granted?
    private var asking: Task<Granted, Error>?
    /// Raised whenever what was asked for before no longer counts.
    private var round = 0
    private var turnedDown = 0
    private var mayAskAt = -TimeInterval.infinity

    init(account: MonitorAccount, nurseryId: String) {
        self.account = account
        self.nurseryId = nurseryId
    }

    func get() async throws -> Granted {
        if let known, known.now - known.at < Self.freshFor { return known }
        if asking == nil {
            guard known != nil || ProcessInfo.processInfo.systemUptime >= mayAskAt else { throw Problem.unavailable }
            _ = ask("direct-grant", [:])
        }
        do {
            return try await asking!.value
        } catch {
            if case Problem.off = error { throw error }
            // Offline, for example: one that still holds will do.
            if let known, known.now < known.exp { return known }
            throw error
        }
    }

    /// A ticket for the connection service, which brings a grant along. `get` waits for it.
    func ticket() async -> DirectAnswer {
        await ask("connection-ticket", ["purpose": "audio"]).value
    }

    /// Someone's access changed, or the iPad turned the grant down.
    func outdated() {
        guard known != nil || asking != nil else { return }
        round += 1
        known = nil
        asking = nil
        mayAskAt = turnedDown == 0 ? -.infinity : ProcessInfo.processInfo.systemUptime + min(300, 10 * pow(3, Double(min(turnedDown, 8) - 1)))
        turnedDown += 1
    }

    func accepted() { turnedDown = 0 }

    private func ask(_ path: String, _ body: [String: String]) -> Task<DirectAnswer, Never> {
        round += 1
        let mine = round
        let (account, nurseryId) = (account, nurseryId)
        let certificate = Self.certificate ?? Task { await DirectEngine.makeCertificate() }
        Self.certificate = certificate
        let answer = Task { () -> DirectAnswer in
            guard let fingerprint = await certificate.value?.fingerprint else {
                Self.certificate = nil
                return .failed
            }
            return await account.directAnswer(path, body.merging(["nurseryId": nurseryId, "fingerprint": fingerprint]) { $1 })
        }
        asking = Task { [weak self] in
            let answer = await answer.value
            guard let self else { throw Problem.unavailable }
            defer { if mine == self.round { self.asking = nil } }
            let given: (grant: String, publicKey: String)
            switch answer {
            case let .ticket(_, _, grant?, publicKey?): given = (grant, publicKey)
            case let .grant(grant, publicKey): given = (grant, publicKey)
            case .off: throw Problem.off
            default: throw Problem.unavailable
            }
            // Our server may have signed it just before access changed.
            guard mine == self.round, let certificate = await certificate.value, let claims = DirectGrant(reading: given.grant) else { throw Problem.unavailable }
            let granted = Granted(
                certificate: certificate.value, grant: given.grant, publicKey: given.publicKey,
                clock: ServerClock(at: claims.at, wall: Date(), steady: ProcessInfo.processInfo.systemUptime), at: claims.at, exp: claims.exp
            )
            self.known = granted
            return granted
        }
        return answer
    }
}

/// This phone's line to one nursery through the connection service: opened with a
/// ticket from our server, kept open, and opened again whenever it ends. It only
/// carries what sets up a stream. Like utils/connection/socket.ts.
@MainActor
final class DirectLine {
    private static let pingEvery: TimeInterval = 20
    private static let answerLimit: TimeInterval = 10
    /// When there is reason to doubt the line.
    private static let checkLimit: TimeInterval = 2

    var onMessage: ((LineMessage) -> Void)?
    /// Someone's access changed: no older grant is taken any more.
    var onAccessChanged: (() -> Void)?
    /// Our server says that direct streaming is off.
    var onOff: (() -> Void)?
    /// This family has no LiveKit, as far as is known by now.
    var isHomeOnly: () -> Bool = { false }
    /// Stays true for up to half a minute after reception is lost.
    private(set) var isOpen = false
    /// The last `probe` was answered quickly, so the network worked at that moment.
    private(set) var didAnswerProbe = false
    private var probedAt = -TimeInterval.infinity

    private let ticket: () async -> DirectAnswer
    /// Where the last ticket was for.
    private var service: URL?
    private var socket: URLSessionWebSocketTask?
    private var backoff = LineBackoff()
    /// Raised for each attempt, so an old one that finishes late changes nothing.
    private var attempt = 0
    private var isClosed = false
    private var mayHurry = false
    /// The first offer is usually ready before the line is, and then goes out with it.
    private var waitingOffer: String?
    private var retry: Task<Void, Never>?
    private var answer: Task<Void, Never>?
    private var ping: Task<Void, Never>?

    init(ticket: @escaping () async -> DirectAnswer) { self.ticket = ticket }

    /// Whether the service is there at all, which costs our server nothing.
    private static func answers(_ service: URL) async -> Bool {
        let request = URLRequest(url: service, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: answerLimit)
        return (try? await URLSession.shared.data(for: request)) != nil
    }

    private static func origin(of socket: URL) -> URL? {
        var parts = URLComponents(url: socket, resolvingAgainstBaseURL: false)
        parts?.scheme = socket.scheme == "ws" ? "http" : "https"
        parts?.path = "/"
        parts?.query = nil
        return parts?.url
    }

    func open() {
        guard !isClosed else { return }
        retry?.cancel()
        drop()
        let current = attempt
        mayHurry = false
        Task {
            if isHomeOnly(), backoff.asksServiceFirst, let service {
                let answers = await Self.answers(service)
                guard current == attempt, !isClosed else { return }
                guard backoff.service(answers: answers, now: ProcessInfo.processInfo.systemUptime) else { return again(after: .failed) }
            }
            backoff.askedForTicket(now: ProcessInfo.processInfo.systemUptime)
            let answer = await ticket()
            guard current == attempt, !isClosed else { return }
            guard case let .ticket(url, ticket, _, _) = answer else {
                // Refused: whether this phone or its room is gone is for the media token to say.
                again(after: answer == .off ? .off : answer == .unreachable ? .failed : .noTicket)
                if answer == .off { onOff?() }
                return
            }
            let socket = URLSession.shared.webSocketTask(with: url, protocols: ["riselight.v1", "ticket.\(ticket)"])
            self.socket = socket
            backoff.gotTicket()
            service = Self.origin(of: url)
            socket.resume()
            expectAnswer(within: Self.answerLimit)
            receive(on: socket)
        }
    }

    @discardableResult
    func send(_ message: String) -> Bool {
        guard isOpen, let socket else { return false }
        socket.send(.string(message)) { _ in }
        return true
    }

    func offer(_ message: String) { waitingOffer = send(message) ? nil : message }
    func forgetOffer() { waitingOffer = nil }

    /// The network may have changed: find out now whether this line still works,
    /// and don't sit out a wait.
    func check() {
        if socket != nil { return doubt(within: Self.checkLimit) }
        if mayHurry { open() }
    }

    /// Another network, or the same one back. `check` does the rest.
    func networkChanged() { backoff.networkChanged() }

    /// Only asks. What becomes of a line that doesn't answer is for `check` and the pings.
    func probe() {
        didAnswerProbe = false
        probedAt = -.infinity
        guard isOpen, let socket else { return }
        probedAt = ProcessInfo.processInfo.systemUptime
        socket.send(.string("ping")) { _ in }
    }

    func close() {
        isClosed = true
        retry?.cancel()
        drop()
    }

    private func drop() {
        attempt += 1
        answer?.cancel()
        ping?.cancel()
        isOpen = false
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
    }

    private func again(after end: LineBackoff.End) {
        drop()
        guard !isClosed else { return }
        let wait = backoff.wait(after: end, homeOnly: isHomeOnly())
        mayHurry = wait.mayHurry
        retry = Task { [weak self] in
            // Spread out, so a restarted service isn't met by everyone at once.
            try? await Task.sleep(nanoseconds: UInt64(wait.seconds * .random(in: 0.75 ... 1.25) * 1e9))
            if !Task.isCancelled { self?.open() }
        }
    }

    private func doubt(within limit: TimeInterval) {
        guard isOpen, let socket else { return }
        socket.send(.string("ping")) { _ in }
        expectAnswer(within: limit)
    }

    private func expectAnswer(within limit: TimeInterval) {
        answer?.cancel()
        answer = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(limit * 1e9))
            guard !Task.isCancelled, let self else { return }
            // Doubted, and rightly: the next one may well work.
            if limit == Self.checkLimit { self.open() } else { self.again(after: .failed) }
        }
    }

    private func receive(on socket: URLSessionWebSocketTask) {
        socket.receive { [weak self] result in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self, self.socket === socket else { return }
                    guard case let .success(message) = result else {
                        let code = socket.closeCode.rawValue
                        self.again(after: code == 0 ? .failed : .closed(code))
                        if code == 4003 { self.onAccessChanged?() }
                        return
                    }
                    self.receive(on: socket)
                    self.answer?.cancel()
                    if ProcessInfo.processInfo.systemUptime - self.probedAt <= Self.checkLimit { self.didAnswerProbe = true }
                    if case let .string(text) = message, let said = LineMessage(text) { self.heard(said) }
                }
            }
        }
    }

    private func heard(_ message: LineMessage) {
        guard message == .welcome else {
            onMessage?(message)
            return
        }
        isOpen = true
        if let waitingOffer { offer(waitingOffer) }
        ping?.cancel()
        ping = Task { [weak self] in
            var open: TimeInterval = 0
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(Self.pingEvery * 1e9))
                guard !Task.isCancelled, let self else { return }
                open += Self.pingEvery
                if open > LineBackoff.goodAfter { self.backoff.wasGood() }
                self.doubt(within: Self.answerLimit)
            }
        }
    }
}
