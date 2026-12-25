import { ethers } from "ethers";

/**
 * Wraps ethers.NonceManager to automatically recover and reset cached nonces
 * after failed transaction submissions (e.g. gas estimation reverts before broadcast)
 * while serializing submissions and preserving in-flight nonce monotonicity so
 * concurrent failures or lagging/failing RPC lookups cannot cause nonce collisions.
 */
export class RecoverableNonceManager extends ethers.NonceManager {
  #queue = Promise.resolve();
  #highestSentNonce = -1;

  /**
   * @param {ethers.Signer} signer
   */
  constructor(signer) {
    super(signer);
    if ("address" in signer) {
      this.address = signer.address;
    }
  }

  reset() {
    super.reset();
    this.#highestSentNonce = -1;
  }

  /**
   * @param {ethers.TransactionRequest} tx
   */
  async sendTransaction(tx) {
    const run = async () => {
      const noncePromise = this.getNonce("pending");
      // Attach no-op handler immediately to prevent unhandled rejection if population fails first
      noncePromise.catch(() => {});
      this.increment();

      let populatedTx;
      try {
        const nonce = await noncePromise;
        const safeNonce =
          this.#highestSentNonce >= 0 && nonce <= this.#highestSentNonce
            ? this.#highestSentNonce + 1
            : nonce;
        populatedTx = await this.signer.populateTransaction(tx);
        populatedTx.nonce = safeNonce;
      } catch (err) {
        // Known pre-broadcast failure (e.g. estimateGas / simulation revert or nonce lookup failure):
        // Reset the base cache, but preserve #highestSentNonce if an earlier tx already broadcast.
        if (this.#highestSentNonce < 0) {
          this.reset();
        } else {
          super.reset();
        }
        throw err;
      }

      try {
        const sent = await this.signer.sendTransaction(populatedTx);
        if (typeof populatedTx.nonce === "number" && populatedTx.nonce > this.#highestSentNonce) {
          this.#highestSentNonce = populatedTx.nonce;
        }
        return sent;
      } catch (err) {
        await this.reconcileNonce(populatedTx);
        throw err;
      }
    };

    const result = this.#queue.then(run, run);
    this.#queue = result.catch(() => {});
    return result;
  }

  /**
   * @param {ethers.TransactionRequest} tx
   */
  async reconcileNonce(tx) {
    try {
      if (this.signer.provider && tx?.nonce !== undefined) {
        const address = await this.getAddress();
        const pendingCount = await this.signer.provider.getTransactionCount(address, "pending");
        if (pendingCount <= tx.nonce && tx.nonce > this.#highestSentNonce) {
          // Only roll back when this failed tx was beyond every successfully broadcast nonce.
          super.reset();
        } else if (pendingCount > this.#highestSentNonce + 1) {
          // Node has moved past all tracked broadcasts; safely resync with the provider.
          this.reset();
        }
      }
    } catch {
      // Do not blindly reset cached nonces when the RPC nonce lookup itself fails.
    }
  }
}
