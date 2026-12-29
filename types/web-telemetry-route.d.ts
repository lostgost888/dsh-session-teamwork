/**
 * @module @lostgost/dsh-session-teamwork/web-telemetry-route
 * 只读看板数据宿主 Web 路由契约
 */

/** 宿主 Web 服务探针键序列 */
export declare const WEB_SERVER_KEYS: readonly ['webServer', 'httpServer'];

/** 规范化宿主路由路径 */
export declare const TELEMETRY_ROUTE_PATH: '/plugins/dsh-session-teamwork/telemetry';

/** 宿主 HTTP 路由透传的已准入 Peer 视图。 */
export interface AdmittedTelemetryPeer {
  readonly principal: { readonly kind: string };
  readonly signal: AbortSignal;
}

/** 认证围栏包装后的路由注册门面 */
export interface AuthenticatedWebRoutes {
  register(route: {
    kind: string;
    path: string;
    handler: (req: any, res: any, peer: AdmittedTelemetryPeer) => Promise<void> | void;
  }): unknown;
}

/**
 * 显式采用 WebServer required 准入，并仅允许已准入的所有者读取全局视图。
 */
export declare function authenticatedWebRoutes(server: any): AuthenticatedWebRoutes;

/**
 * 构造 GET-only 只读看板数据处理器，非 GET 请求返回 405。
 */
export declare function createTelemetryHandler(
  ctx: any,
  deps?: { logger?: any }
): (req: any, res: any, peer?: AdmittedTelemetryPeer) => Promise<void>;

/**
 * 懒加载挂载看板数据路由；无 Web 宿主时保持 tool-only 回退运行。
 */
export declare function installTelemetryWebSurface(
  ctx: any,
  deps?: { logger?: any }
): {
  tryRegister(): boolean;
  registered(): boolean;
};
