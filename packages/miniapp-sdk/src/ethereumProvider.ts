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

// Timeout for wallet operations (2 minutes for user to approve)
const WALLET_OPERATION_TIMEOUT_MS = 120_000

// Retry configuration for transient failures (#639)
const MAX_RETRIES = 3
const INITIAL_RETRY_DELAY_MS = 500

// Enable debug logging for retries (set via localStorage or env)
const DEBUG_RETRIES =
  typeof window !== 'undefined' &&
  typeof localStorage !== 'undefined' &&
  localStorage.getItem('MINIAPP_DEBUG_RETRIES') === 'true'

// Methods that require user interaction and should have longer timeout
// These methods should NOT be retried to prevent duplicate transactions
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

// Connection methods that prompt user but are safe to retry (not transactions)
const CONNECTION_METHODS = new Set([
  'eth_requestAccounts',
  'wallet_requestPermissions',
])

// Error patterns that indicate transient failures worth retrying (#639)
// These are typically host communication issues that resolve on retry
const TRANSIENT_ERROR_PATTERNS = [
  /origin not allowed/i,
  /wallets:connect/i,
  /connection.*timeout/i,
  /failed to connect/i,
  /provider not ready/i,
  /not initialized/i,
  /disconnected/i,
  /network error/i,
  /request failed/i,
]

/**
 * Checks if an error is a transient failure that should be retried.
 * These are typically connection/origin issues that resolve on retry.
 */
function isTransientError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const message = error.message || ''
  return TRANSIENT_ERROR_PATTERNS.some((pattern) => pattern.test(message))
}

/**
 * Delays execution for the specified milliseconds.
 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Wraps a promise with a timeout that rejects if the operation takes too long.
 * This is especially important for wallet operations where the host may not
 * properly return a response after user interaction.
 */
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
            `The transaction may still be pending - check your wallet or block explorer. ` +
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

/**
 * Executes a single provider request attempt with timeout.
 */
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

const providerConfig = {
  ...emitter,
  async request(args) {
    const request = store.prepare(args)
    const method = args.method

    // Determine timeout based on method type
    // User interaction and connection methods get longer timeout
    const isUserInteraction = USER_INTERACTION_METHODS.has(method)
    const isConnection = CONNECTION_METHODS.has(method)
    const timeoutMs =
      isUserInteraction || isConnection ? WALLET_OPERATION_TIMEOUT_MS : 30_000

    // Retry logic:
    // - User interaction methods (signing/transactions): NO retry (prevent duplicates)
    // - Connection methods (eth_requestAccounts): CAN retry (safe, no tx)
    // - Read methods (eth_call, etc.): CAN retry
    const canRetry = !isUserInteraction || isConnection
    const maxRetries = canRetry ? MAX_RETRIES : 1
    let lastError: unknown

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        return await executeRequest(request, method, timeoutMs)
      } catch (e) {
        lastError = e

        // Don't retry if user rejected or it's a known RPC error
        if (
          e instanceof Provider.UserRejectedRequestError ||
          e instanceof Provider.ProviderRpcError ||
          e instanceof RpcResponse.BaseError
        ) {
          throw e
        }

        // Retry transient errors with exponential backoff (#639)
        if (isTransientError(e) && attempt < maxRetries) {
          const retryDelay = INITIAL_RETRY_DELAY_MS * Math.pow(2, attempt - 1)
          if (DEBUG_RETRIES) {
            console.debug(
              `[miniapp-sdk] Retry ${attempt}/${maxRetries} for ${method} ` +
                `in ${retryDelay}ms: ${e instanceof Error ? e.message : e}`,
            )
          }
          await delay(retryDelay)
          continue
        }

        // No more retries - throw the error
        break
      }
    }

    // Convert final error to appropriate type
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

export async function getEthereumProvider(): Promise<
  Provider.Provider | undefined
> {
  try {
    const capabilities = await miniAppHost.getCapabilities()
    if (
      !capabilities.includes('wallet.getEthereumProvider') &&
      !capabilities.includes('wallet.getEvmProvider' as MiniAppHostCapability)
    ) {
      // We used getEvmProvider for a short period before getEthereumProvider.
      // In case we're talking to an old host, we check the old key.
      return undefined
    }
    return ethereumProvider
  } catch {
    // If this is an old frame host that doesn't support getCapabilities,
    // getEthereumProvider will assume that it's supported
    return ethereumProvider
  }
}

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

// Required to pass SSR
if (typeof document !== 'undefined') {
  // forward eip6963:requestProvider events to the host
  document.addEventListener('eip6963:requestProvider', () => {
    miniAppHost.eip6963RequestProvider()
  })

  // react native webview events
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
  // forward eip6963:requestProvider events to the host
  window.addEventListener('eip6963:requestProvider', () => {
    miniAppHost.eip6963RequestProvider()
  })

  // web events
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
