/**
 * The `./app` entry: the browser runtime every app's client shares, on React,
 * Carbon and the DOM. The session gate, the router, the API client, the breakpoint
 * hooks, the screen states with the hook that loads a screen's data, the
 * team zone's calendar days, and `mountApp`, which mounts the app into the
 * page the server rendered and loads the boot data it carries. An app keeps only its own routes, shell, screens
 * and words.
 */

export { LEADER_WAIT_MS, SESSION_DUE_HEADER, gateSessionFetch, type GateOptions } from "./session-gate.js";

export {
  MAIN_CONTENT_ID,
  ROUTE_TRANSITION_TYPE,
  RouteTransitions,
  Router,
  interceptLinks,
  interceptedPath,
  matchPath,
  matchRoute,
  navigate,
  useLocation,
  type RouteDefinition,
  type RouteParams,
  type RouteTransitionsProps,
  type RouterLocation,
  type RouterProps,
} from "./router.js";

export {
  ApiError,
  REQUEST_DEADLINE_MS,
  SIGN_OUT_PATH,
  SignInRedirect,
  UPLOAD_DEADLINE_MS,
  browserApiClient,
  createApiClient,
  failureOf,
  type ApiClient,
  type ApiClientDeps,
  type ApiLocation,
  type BootDataSource,
  type BodilessMethod,
  type HttpMethod,
  type ProblemFieldError,
  type RequestOptions,
} from "./api.js";

export { BELOW_LG_QUERY, BELOW_MD_QUERY, useBelowLg, useBelowMd } from "./breakpoints.js";

export {
  AppStatesProvider,
  EmptyState,
  ErrorState,
  ForbiddenState,
  LoadingState,
  NotFoundState,
  prefetchResource,
  useResource,
  type AppStatesProviderProps,
  type AppStatesWords,
  type Resource,
  type ResourceOptions,
  type ResourceState,
} from "./states.js";

export { addCalendarDays, mondayOf, startOfTeamDay, teamDate } from "./team-zone.js";

export { BOOT_DATA_MAX_AGE_MS, isBootData } from "./boot-data.js";

export { mountApp, readShellRoot, type MountAppOptions, type ShellRoot, type ShellRootElement } from "./mount.js";
