export class Dispatcher {
  constructor({ store }) { this.store = store }

  #messageFor(recipient, row, attempt) {
    const sender = this.store.getEndpoint(row.sender_address)
    return {
      id: row.id,
      senderShortcode: sender?.shortcode ?? null,
      senderAddress: sender?.address ?? row.sender_address,
      recipientAddress: recipient.address,
      body: row.body,
      replyTo: row.reply_to
    }
  }

  pollOne(recipient) {
    for (const row of this.store.pendingFor(recipient.address)) {
      const attempt = this.store.beginAttempt(row.id, recipient.address, recipient.bindingId, recipient.generation)
      if (!attempt) continue
      return { message: this.#messageFor(recipient, row, attempt), attempt }
    }
    return null
  }

  recordResult(result) {
    return this.store.recordAttemptResult(result)
  }

  async dispatchOne(recipientAddress, deliver) {
    const recipient = this.store.getSessionByAddress(recipientAddress)
    if (!recipient) throw new Error('Recipient session not found')
    for (const row of this.store.pendingFor(recipient.address)) {
      const attempt = this.store.beginAttempt(row.id, recipient.address, recipient.bindingId, recipient.generation)
      if (!attempt) continue
      const message = this.#messageFor(recipient, row, attempt)
      let result
      try {
        result = await deliver({ recipient, message, attempt })
      } catch (error) {
        if (error?.definitelyNotStarted === true) {
          this.store.markDefinitelyNotStarted(attempt.id, 'adapter-proved-dispatch-not-started')
          return { attempt, message, delivery: this.store.getDelivery(row.id, recipient.address).delivery }
        }
        result = { outcome: 'unknown', evidence: 'adapter-outcome-unknown' }
      }
      // A storage error is not new evidence about the native submission.
      const outcome = ['accepted', 'failed', 'unknown'].includes(result?.outcome) ? result.outcome : 'unknown'
      this.store.recordAttemptResult({ ...attempt, attemptId: attempt.id, outcome, evidence: result?.evidence ?? 'adapter-result-unknown' })
      return { attempt, message, delivery: this.store.getDelivery(row.id, recipient.address).delivery }
    }
    return null
  }
}
