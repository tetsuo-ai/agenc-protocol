// `@tetsuo-ai/agenc-wallet/client`: talk to a running wallet service.
// No keys, no chain code, no dependencies beyond node:net.
export { WALLET_CAPABILITIES } from "./types.js";
export type {
  ActivityKind,
  ActivityView,
  AgentPolicy,
  AgentView,
  ApprovalView,
  ContestAction,
  ContestEntry,
  ContestQuote,
  EarnState,
  EarnFundingQuote,
  EarnView,
  JobResult,
  JobStatus,
  JobView,
  Lamports,
  Money,
  ProviderView,
  ServiceView,
  WalletErrorCode,
  WalletErrorShape,
  WalletNetwork,
  WalletOverview,
} from "./types.js";
export { ownerRun, type Finality, type FinalityRow, type GuardedMethod, type OwnerGuardMethods, type OwnerGuardState } from "./owner-guard.js";
export { ShownServices } from "./discovery-tool.js";
export { publicContactQuestion } from "./public-contact.js";
export {
  AGENT_METHODS,
  MAX_FRAME_BYTES,
  type AmountInput, type PriceInput, type TokenInput,
  type MethodParams,
  type MethodResult,
  type PublicContact,
  type RpcHello,
  type RpcHelloReply,
  type RpcRequest,
  type RpcResponse,
  type SeenService,
  type WalletEvent,
  type WalletMethod,
  type WalletMethods,
} from "./protocol.js";
export {
  MAX_LIMITS_MS,
  STANDING_AGENT_METHODS,
  WORK_KINDS,
  type BotLimits,
  type LimitsInput,
  type LimitsView,
  type WorkKind,
} from "./limits.js";
export {
  connectWallet,
  createLineReader,
  WalletClientError,
  type WalletClient,
  type WalletClientOptions,
} from "./socket-client.js";
export {
  formatDuration, parseUsdc, USDC_MINT, exactAmount,
  formatMoney,
  formatSol,
  formatUsd,
  formatWait,
} from "./format.js";
export {
  deliveryFileProblem,
  deliveryFileType,
  isPictureType,
  MAX_DELIVERY_FILE_BYTES,
  MAX_DELIVERY_FILES,
  splitDelivery,
  withFiles,
  type DeliveryFile,
} from "./delivery-files.js";
export {
  MARKET_TOOL_INSTRUCTIONS,
  MARKET_TOOLS,
  runMarketTool,
  type MarketToolName,
  type MarketToolOptions,
  type MarketToolResult,
  type MarketToolSpec,
} from "./tools.js";
