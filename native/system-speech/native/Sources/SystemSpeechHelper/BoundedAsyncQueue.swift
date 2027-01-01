import Foundation

/// Bounded FIFO async sequence that suspends producers at capacity and wakes waiters on close.
final class BoundedAsyncQueue<Element: Sendable>: AsyncSequence, @unchecked Sendable {
    private enum State {
        case open
        case finished
        case closed(any Error)
    }

    private final class ProducerSlot: @unchecked Sendable {
        var element: Element?
        var continuation: CheckedContinuation<Void, any Error>?
        var cancelled = false

        init(element: Element) {
            self.element = element
        }
    }

    private final class ConsumerSlot: @unchecked Sendable {
        var continuation: CheckedContinuation<Element?, Never>?
        var cancelled = false
    }

    private final class ConsumerGuard: @unchecked Sendable {
        private let queue: BoundedAsyncQueue<Element>

        init(queue: BoundedAsyncQueue<Element>) {
            self.queue = queue
        }

        deinit {
            queue.closeIfOpen(error: HelperError(code: .transcriptionFailed))
        }
    }

    struct Iterator: AsyncIteratorProtocol, Sendable {
        private let queue: BoundedAsyncQueue<Element>
        private let guardToken: ConsumerGuard

        fileprivate init(queue: BoundedAsyncQueue<Element>) {
            self.queue = queue
            self.guardToken = ConsumerGuard(queue: queue)
        }

        mutating func next() async -> Element? {
            await queue.next()
        }
    }

    private let capacity: Int
    private let lock = NSLock()
    private var state: State = .open
    private var buffer: [Element] = []
    private var producers: [ProducerSlot] = []
    private var consumer: ConsumerSlot?

    init(capacity: Int) {
        precondition(capacity > 0)
        self.capacity = capacity
    }

    func makeAsyncIterator() -> Iterator {
        Iterator(queue: self)
    }

    private enum PushFastResult {
        case enqueued
        case handedOff(CheckedContinuation<Element?, Never>?)
        case full
        case failed(any Error)
    }

    private enum NextFastResult {
        case value(Element, CheckedContinuation<Void, any Error>?)
        case closed
        case empty
    }

    private func tryPushFastPath(_ element: Element) -> PushFastResult {
        lock.lock()
        defer { lock.unlock() }
        switch state {
        case .finished:
            return .failed(HelperError(code: .invalidRequest))
        case let .closed(error):
            return .failed(error)
        case .open:
            if let waiting = consumer {
                consumer = nil
                let continuation = waiting.continuation
                waiting.continuation = nil
                return .handedOff(continuation)
            }
            if buffer.count < capacity && producers.isEmpty {
                buffer.append(element)
                return .enqueued
            }
            return .full
        }
    }

    private func tryNextFastPath() -> NextFastResult {
        lock.lock()
        defer { lock.unlock() }
        if !buffer.isEmpty {
            let (item, producerContinuation) = popAndAdmitLocked()
            return .value(item, producerContinuation)
        }
        switch state {
        case .finished, .closed:
            return .closed
        case .open:
            return .empty
        }
    }

    func push(_ element: Element) async throws {
        try Task.checkCancellation()

        switch tryPushFastPath(element) {
        case .enqueued:
            return
        case let .handedOff(continuation):
            continuation?.resume(returning: element)
            return
        case let .failed(error):
            throw error
        case .full:
            break
        }

        let slot = ProducerSlot(element: element)
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                lock.lock()
                if slot.cancelled {
                    lock.unlock()
                    continuation.resume(throwing: CancellationError())
                    return
                }
                switch state {
                case .finished:
                    slot.element = nil
                    lock.unlock()
                    continuation.resume(throwing: HelperError(code: .invalidRequest))
                    return
                case let .closed(error):
                    slot.element = nil
                    lock.unlock()
                    continuation.resume(throwing: error)
                    return
                case .open:
                    break
                }
                if let waiting = consumer {
                    consumer = nil
                    let item = slot.element!
                    slot.element = nil
                    let consumerContinuation = waiting.continuation
                    waiting.continuation = nil
                    lock.unlock()
                    consumerContinuation?.resume(returning: item)
                    continuation.resume()
                    return
                }
                if buffer.count < capacity && producers.isEmpty {
                    let item = slot.element!
                    slot.element = nil
                    buffer.append(item)
                    lock.unlock()
                    continuation.resume()
                    return
                }
                slot.continuation = continuation
                producers.append(slot)
                lock.unlock()
            }
        } onCancel: {
            lock.lock()
            slot.cancelled = true
            slot.element = nil
            let continuation = slot.continuation
            slot.continuation = nil
            if continuation != nil {
                producers.removeAll { $0 === slot }
            }
            lock.unlock()
            continuation?.resume(throwing: CancellationError())
        }
    }

    func finish() {
        lock.lock()
        guard case .open = state else {
            lock.unlock()
            return
        }
        state = .finished
        var consumerContinuation: CheckedContinuation<Element?, Never>?
        if buffer.isEmpty, let waiting = consumer {
            consumer = nil
            consumerContinuation = waiting.continuation
            waiting.continuation = nil
        }
        lock.unlock()
        consumerContinuation?.resume(returning: nil)
    }

    func close(error: any Error) {
        let drained = transitionToClosed(error: error, onlyIfOpen: false)
        resumeDrained(drained, error: error)
    }

    func closeIfOpen(error: any Error) {
        let drained = transitionToClosed(error: error, onlyIfOpen: true)
        resumeDrained(drained, error: error)
    }

    func next() async -> Element? {
        if Task.isCancelled {
            closeIfOpen(error: CancellationError())
            return nil
        }

        switch tryNextFastPath() {
        case let .value(item, producerContinuation):
            producerContinuation?.resume()
            return item
        case .closed:
            return nil
        case .empty:
            break
        }

        let slot = ConsumerSlot()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Element?, Never>) in
                lock.lock()
                if slot.cancelled {
                    let drained = transitionToClosedLocked(error: CancellationError(), onlyIfOpen: true)
                    lock.unlock()
                    continuation.resume(returning: nil)
                    resumeDrained(drained, error: CancellationError())
                    return
                }
                if !buffer.isEmpty {
                    let (item, producerContinuation) = popAndAdmitLocked()
                    lock.unlock()
                    producerContinuation?.resume()
                    continuation.resume(returning: item)
                    return
                }
                guard case .open = state else {
                    lock.unlock()
                    continuation.resume(returning: nil)
                    return
                }
                slot.continuation = continuation
                consumer = slot
                lock.unlock()
            }
        } onCancel: {
            lock.lock()
            slot.cancelled = true
            var consumerContinuation: CheckedContinuation<Element?, Never>?
            if consumer === slot {
                consumer = nil
                consumerContinuation = slot.continuation
                slot.continuation = nil
            }
            let drained = transitionToClosedLocked(error: CancellationError(), onlyIfOpen: true)
            lock.unlock()
            consumerContinuation?.resume(returning: nil)
            resumeDrained(drained, error: CancellationError())
        }
    }

    private struct DrainedWaiters {
        var consumer: CheckedContinuation<Element?, Never>?
        var producers: [CheckedContinuation<Void, any Error>] = []
    }

    private func popAndAdmitLocked() -> (Element, CheckedContinuation<Void, any Error>?) {
        let item = buffer.removeFirst()
        guard !producers.isEmpty else { return (item, nil) }
        let waiting = producers.removeFirst()
        let admitted = waiting.element!
        waiting.element = nil
        let continuation = waiting.continuation
        waiting.continuation = nil
        buffer.append(admitted)
        return (item, continuation)
    }

    private func transitionToClosed(error: any Error, onlyIfOpen: Bool) -> DrainedWaiters {
        lock.lock()
        let drained = transitionToClosedLocked(error: error, onlyIfOpen: onlyIfOpen)
        lock.unlock()
        return drained
    }

    private func transitionToClosedLocked(error: any Error, onlyIfOpen: Bool) -> DrainedWaiters {
        switch state {
        case .closed:
            return DrainedWaiters()
        case .finished where onlyIfOpen:
            return DrainedWaiters()
        case .open, .finished:
            return drainLocked(error: error)
        }
    }

    private func drainLocked(error: any Error) -> DrainedWaiters {
        state = .closed(error)
        buffer.removeAll()
        var drained = DrainedWaiters()
        if let waiting = consumer {
            consumer = nil
            drained.consumer = waiting.continuation
            waiting.continuation = nil
        }
        drained.producers.reserveCapacity(producers.count)
        for waiting in producers {
            waiting.element = nil
            if let continuation = waiting.continuation {
                waiting.continuation = nil
                drained.producers.append(continuation)
            }
        }
        producers.removeAll()
        return drained
    }

    // Resume outside the lock so callbacks can re-enter the queue without deadlocking.
    private func resumeDrained(_ drained: DrainedWaiters, error: any Error) {
        drained.consumer?.resume(returning: nil)
        for continuation in drained.producers {
            continuation.resume(throwing: error)
        }
    }
}
