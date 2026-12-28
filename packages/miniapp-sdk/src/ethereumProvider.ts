import type {
  EthProviderWireEvent,
  MiniAppClientEvent,
  MiniAppHostCapability,
} from '@farcaster/miniapp-core'
import type {
  AnnounceProviderParameters,
  AnnounceProviderReturnType,
  EIP1193Provider,
  EIP6963ProviderDetail,
} from 'mipd'
import * as Provider from 'ox/Provider'
import * as RpcRequest from 'ox/RpcRequest'
import * as RpcResponse from 'ox/RpcResponse'
import { miniAppHost } from './miniAppHost.ts'

const emitter = Provider.createEmitter()
const store = RpcRequest.createStore()

// ============================================================
// CONFIGURATION
// ============================================================

// Timeout for wallet operations (2 minutes for user to approve)
const WALLET_OPERATION_TIMEOUT_MS = 120_000

// Retry configuration for transient failures (#639)
const MAX_RETRIES = 3
const MAX_CONNECTION_RETRIES = 5 // More retries for connection methods
const INITIAL_RETRY_DELAY_MS = 300 // Start faster
const MAX_RETRY_DELAY_MS = 4000 // Cap the delay

// Host readiness configuration
const HOST_READY_TIMEOUT_MS = 5000
const HOST_READY_CHECK_INTERVAL_MS = 100

// Enable debug logging (set via localStorage)
const DEBUG =
  typeof window !== 'undefined' &&
  typeof localStorage !== 'undefined' &&
  localStorage.getItem('MINIAPP_DEBUG') === 'true'

// ============================================================
// METHOD CLASSIFICATIONS
// ============================================================

// Methods that require user interaction - should NOT be retried (prevent duplicates)
const USER_INTERACTION_METHODS = new Set([
  'eth_sendTransaction',
  'eth_signTransaction',
  'eth_sign',
  'personal_sign',
  'eth_signTypedData',
  'eth_signTypedData_v3',
  'eth_signTypedData_v4',
  'wallet_sendCalls',
  'wallet_switchEthereumChain',
  'wallet_addEthereumChain',
])

// Connection methods - safe to retry with more attempts
const CONNECTION_METHODS = new Set([
  'eth_requestAccounts',
  'wallet_requestPermissions',
  'eth_accounts',
  'eth_chainId',
])

// Read-only methods - safe to retry
const READ_METHODS = new Set([
  'eth_call',
  'eth_estimateGas',
  'eth_getBalance',
  'eth_getCode',
  'eth_getStorageAt',
  'eth_getTransactionCount',
  'eth_getBlockByNumber',
  'eth_getBlockByHash',
  'eth_getTransactionByHash',
  'eth_getTransactionReceipt',
  'eth_blockNumber',
  'eth_gasPrice',
  'eth_feeHistory',
  'net_version',
])

// ============================================================
// ERROR PATTERNS (#639)
// ============================================================

// Transient INFRASTRUCTURE errors - happen BEFORE user sees anything
// These are safe to retry even for signing methods
const TRANSIENT_INFRASTRUCTURE_PATTERNS = [
  // iOS specific - WebView not fully initialized
  /origin not allowed/i,
  /not allowed by access control/i,
  // Android specific - wallet connection not established
  /wallets:connect/i,
  /wallet.*connect.*timeout/i,
  // General connection/init issues
  /connection.*timeout/i,
  /failed to connect/i,
  /provider not ready/i,
  /not initialized/i,
  /disconnected/i,
  /network error/i,
  /request failed/i,
  /host not ready/i,
  /communication error/i,
  /postMessage failed/i,
  /channel closed/i,
  // Comlink errors
  /cannot read property/i,
  /proxy has been released/i,
  // RPC internal errors that indicate infrastructure issues
  /-32603/i, // Internal error code often used for infra issues
]

// Permanent errors that should NEVER be retried
const PERMANENT_ERROR_PATTERNS = [
  /user rejected/i,
  /user denied/i,
  /user cancelled/i,
  /unauthorized/i,
  /unsupported method/i,
  /invalid params/i,
  /method not found/i,
  /insufficient funds/i,
  /nonce too low/i,
  /already known/i,
  /replacement.*underpriced/i,
]

// ============================================================
// CONNECTION STATE TRACKING
// ============================================================

let hostReady = false
let lastSuccessfulRequest = 0
let consecutiveFailures = 0
const CONNECTION_STALE_MS = 30_000 // Consider connection stale after 30s of no activity

/**
 * Check if connection might be stale and need refresh
 */
function isConnectionStale(): boolean {
  if (!hostReady) return true
  if (consecutiveFailures >= 2) return true
  if (Date.now() - lastSuccessfulRequest > CONNECTION_STALE_MS) return true
  return false
}

/**
 * Mark connection as healthy after successful request
 */
function markConnectionHealthy(): void {
  hostReady = true
  lastSuccessfulRequest = Date.now()
  consecutiveFailures = 0
}

/**
 * Mark connection failure
 */
function markConnectionFailed(): void {
  consecutiveFailures++
}

// ============================================================
// ERROR CLASSIFICATION
// ============================================================

/**
 * Extract error message from various error types
 */
function getErrorMessage(error: unknown): string {
  if (error instanceof Provider.ProviderRpcError) {
    return `${error.code} ${error.message || ''}`
  }
  if (error instanceof Error) {
    return error.message || ''
  }
  return String(error)
}

/**
 * Check if error is a transient infrastructure issue.
 * These errors happen BEFORE the user sees any wallet UI,
 * so they're safe to retry even for signing methods.
 */
function isTransientInfrastructureError(error: unknown): boolean {
  const message = getErrorMessage(error)

  // Permanent errors take precedence
  if (PERMANENT_ERROR_PATTERNS.some((p) => p.test(message))) {
    return false
  }

  return TRANSIENT_INFRASTRUCTURE_PATTERNS.some((p) => p.test(message))
}

/**
 * Check if error is permanent and should never be retried
 */
function isPermanentError(error: unknown): boolean {
  const message = getErrorMessage(error)
  return PERMANENT_ERROR_PATTERNS.some((p) => p.test(message))
}

// ============================================================
// UTILITY FUNCTIONS
// ============================================================

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Calculate retry delay with exponential backoff and jitter
 */
function getRetryDelay(attempt: number): number {
  // Exponential backoff: 300ms, 600ms, 1200ms, 2400ms, capped at 4000ms
  const baseDelay = INITIAL_RETRY_DELAY_MS * Math.pow(2, attempt - 1)
  const cappedDelay = Math.min(baseDelay, MAX_RETRY_DELAY_MS)
  // Add jitter (±25%) to avoid thundering herd
  const jitter = cappedDelay * 0.25 * (Math.random() * 2 - 1)
  return Math.round(cappedDelay + jitter)
}

function log(message: string, ...args: unknown[]): void {
  if (DEBUG) {
    console.debug(`[miniapp-sdk] ${message}`, ...args)
  }
}

// ============================================================
// HOST READINESS CHECK
// ============================================================

let hostReadyPromise: Promise<boolean> | null = null

/**
 * Wait for the host to be ready before making requests.
 * This helps with #639 where requests fail because host isn't initialized.
 */
async function waitForHostReady(): Promise<boolean> {
  if (hostReady) return true

  // Reuse existing promise if already waiting
  if (hostReadyPromise) return hostReadyPromise

  hostReadyPromise = (async () => {
    const startTime = Date.now()

    while (Date.now() - startTime < HOST_READY_TIMEOUT_MS) {
      try {
        // Try to get capabilities as a readiness check
        await Promise.race([
          miniAppHost.getCapabilities(),
          delay(HOST_READY_CHECK_INTERVAL_MS * 3).then(() => {
            throw new Error('timeout')
          }),
        ])
        hostReady = true
        log('Host ready')
        return true
      } catch {
        // Host not ready yet, wait and retry
        await delay(HOST_READY_CHECK_INTERVAL_MS)
      }
    }

    log('Host readiness check timed out, proceeding anyway')
    return false
  })()

  try {
    return await hostReadyPromise
  } finally {
    hostReadyPromise = null
  }
}

// ============================================================
// TIMEOUT WRAPPER
// ============================================================

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  method?: string,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Provider.ProviderRpcError(
          -32603,
          `Wallet operation timed out after ${timeoutMs / 1000}s. ` +
            `The transaction may still be pending - check your wallet. ` +
            (method ? `Method: ${method}` : ''),
        ),
      )
    }, timeoutMs)

    promise
      .then((result) => {
        clearTimeout(timer)
        resolve(result)
      })
      .catch((error) => {
        clearTimeout(timer)
        reject(error)
      })
  })
}

// ============================================================
// ERROR CONVERSION
// ============================================================

type GenericProviderRpcError = {
  code: number
  details?: string
}

function toProviderRpcError({
  code,
  details,
}: GenericProviderRpcError): Provider.ProviderRpcError {
  switch (code) {
    case 4001:
      return new Provider.UserRejectedRequestError()
    case 4100:
      return new Provider.UnauthorizedError()
    case 4200:
      return new Provider.UnsupportedMethodError()
    case 4900:
      return new Provider.DisconnectedError()
    case 4901:
      return new Provider.ChainDisconnectedError()
    default:
      return new Provider.ProviderRpcError(
        code,
        details ?? 'Unknown provider RPC error',
      )
  }
}

// ============================================================
// REQUEST EXECUTION
// ============================================================

async function executeRequest(
  request: ReturnType<typeof store.prepare>,
  method: string,
  timeoutMs: number,
): Promise<unknown> {
  try {
    const responsePromise = miniAppHost
      .ethProviderRequestV2(request)
      .then((res) => RpcResponse.parse(res, { request, raw: true }))

    const response = await withTimeout(responsePromise, timeoutMs, method)

    if (response.error) {
      throw toProviderRpcError(response.error)
    }

    return response.result
  } catch (e) {
    // ethProviderRequestV2 not supported, fall back to v1
    if (
      e instanceof Error &&
      e.message.match(/cannot read property 'apply'/i)
    ) {
      const v1Promise = miniAppHost.ethProviderRequest(request)
      return await withTimeout(v1Promise, timeoutMs, method)
    }
    throw e
  }
}

// ============================================================
// PROVIDER CONFIGURATION
// ============================================================

const providerConfig = {
  ...emitter,
  async request(args) {
    const request = store.prepare(args)
    const method = args.method

    // Classify the method
    const isUserInteraction = USER_INTERACTION_METHODS.has(method)
    const isConnection = CONNECTION_METHODS.has(method)

    // Determine timeout
    const timeoutMs =
      isUserInteraction || isConnection ? WALLET_OPERATION_TIMEOUT_MS : 30_000

    // Determine BASE retry count by method type
    // Note: For user interaction methods, we still allow retries for
    // infrastructure errors that happen BEFORE the user sees anything
    let maxRetries: number
    if (isConnection) {
      maxRetries = MAX_CONNECTION_RETRIES // Critical for startup
    } else {
      maxRetries = MAX_RETRIES // Same for all other methods initially
    }

    // For connection methods or when connection seems stale, wait for host
    if (isConnection || isConnectionStale()) {
      await waitForHostReady()
    }

    let lastError: unknown

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const result = await executeRequest(request, method, timeoutMs)
        markConnectionHealthy()
        return result
      } catch (e) {
        lastError = e
        markConnectionFailed()

        // === NEVER RETRY: User explicitly rejected ===
        if (e instanceof Provider.UserRejectedRequestError) {
          throw e
        }

        // === NEVER RETRY: Known permanent errors ===
        if (isPermanentError(e)) {
          log(`Permanent error for ${method}, not retrying:`, e)
          throw e
        }

        // === CHECK: Is this a transient infrastructure error? ===
        // These errors (origin not allowed, wallets:connect, etc.) happen
        // BEFORE the user sees any wallet UI, so safe to retry even for
        // signing methods like eth_signTypedData_v4 (#639)
        const isInfraError = isTransientInfrastructureError(e)

        // For user interaction methods (signing), ONLY retry infra errors
        // This prevents duplicate transaction prompts while still recovering
        // from "origin not allowed" and "wallets:connect" failures
        if (isUserInteraction && !isInfraError) {
          log(`Non-infrastructure error for ${method}, not retrying:`, e)
          throw e
        }

        // === RETRY LOGIC ===
        const hasRetriesLeft = attempt < maxRetries
        const shouldRetry = isInfraError && hasRetriesLeft

        if (shouldRetry) {
          const retryDelay = getRetryDelay(attempt)
          log(
            `Retry ${attempt}/${maxRetries} for ${method} in ${retryDelay}ms:`,
            getErrorMessage(e),
          )

          // Reset host readiness to force re-check
          hostReady = false
          await waitForHostReady()

          await delay(retryDelay)
          continue
        }

        // No more retries available
        log(`All retries exhausted for ${method}:`, getErrorMessage(e))
        break
      }
    }

    // Return the final error in appropriate format
    if (
      lastError instanceof Provider.ProviderRpcError ||
      lastError instanceof RpcResponse.BaseError
    ) {
      throw lastError
    }

    throw new RpcResponse.InternalError({
      message: lastError instanceof Error ? lastError.message : undefined,
    })
  },
} satisfies Parameters<typeof Provider.from>[0]

export const ethereumProvider: ReturnType<typeof Provider.from> =
  Provider.from(providerConfig)

// ============================================================
// PUBLIC API
// ============================================================

export async function getEthereumProvider(): Promise<
  Provider.Provider | undefined
> {
  try {
    const capabilities = await miniAppHost.getCapabilities()
    if (
      !capabilities.includes('wallet.getEthereumProvider') &&
      !capabilities.includes('wallet.getEvmProvider' as MiniAppHostCapability)
    ) {
      return undefined
    }
    return ethereumProvider
  } catch {
    // If getCapabilities fails, assume provider is supported
    return ethereumProvider
  }
}

// ============================================================
// EIP-6963 PROVIDER ANNOUNCEMENT
// ============================================================

function announceEvmProvider(
  detail: AnnounceProviderParameters,
): AnnounceProviderReturnType {
  const event: CustomEvent<EIP6963ProviderDetail> = new CustomEvent(
    'eip6963:announceProvider',
    { detail: Object.freeze(detail) },
  )

  window.dispatchEvent(event)

  const handler = () => window.dispatchEvent(event)
  window.addEventListener('eip6963:requestProvider', handler)
  return () => window.removeEventListener('eip6963:requestProvider', handler)
}

// ============================================================
// EVENT LISTENERS
// ============================================================

// Required to pass SSR
if (typeof document !== 'undefined') {
  document.addEventListener('eip6963:requestProvider', () => {
    miniAppHost.eip6963RequestProvider()
  })

  // React Native WebView events
  document.addEventListener('FarcasterFrameEthProviderEvent', (event) => {
    if (event instanceof MessageEvent) {
      const ethProviderEvent = event.data as EthProviderWireEvent
      // @ts-expect-error
      emitter.emit(ethProviderEvent.event, ...ethProviderEvent.params)
    }
  })

  document.addEventListener('FarcasterFrameEvent', (event) => {
    if (event instanceof MessageEvent) {
      const miniAppEvent = event.data as MiniAppClientEvent
      if (miniAppEvent.event === 'eip6963:announceProvider') {
        announceEvmProvider({
          info: miniAppEvent.info,
          provider: ethereumProvider as EIP1193Provider,
        })
      }
    }
  })
}

// Required to pass SSR
if (typeof window !== 'undefined') {
  window.addEventListener('eip6963:requestProvider', () => {
    miniAppHost.eip6963RequestProvider()
  })

  // Web events
  window.addEventListener('message', (event) => {
    if (event instanceof MessageEvent) {
      if (event.data.type === 'frameEthProviderEvent') {
        const ethProviderEvent = event.data as EthProviderWireEvent
        // @ts-expect-error
        emitter.emit(ethProviderEvent.event, ...ethProviderEvent.params)
      }
    }
  })

  window.addEventListener('message', (event) => {
    if (event instanceof MessageEvent) {
      if (event.data.type === 'frameEvent') {
        const miniAppEvent = event.data.event as MiniAppClientEvent
        if (miniAppEvent.event === 'eip6963:announceProvider') {
          announceEvmProvider({
            info: miniAppEvent.info,
            provider: ethereumProvider as EIP1193Provider,
          })
        }
      }
    }
  })
}
