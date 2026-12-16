/**
 * 设置页入口（服务端）：把 `ssoEnabled()` 传给客户端组件——客户端读不到 `SZYYW_SSO`；
 * 顶部放登录失效横幅（有账号在等登录时才出现）。页面本体见 `settings-client.tsx`。
 */
import { ssoEnabled } from "@szyyw/auth";
import { SettingsClient } from "./settings-client.tsx";
import { LoginAlertServer } from "../login-alert-server.tsx";
import { SiteBlockAlertServer } from "../site-block-alert-server.tsx";

export const dynamic = "force-dynamic";

export default function SettingsPage() {
  return (
    <>
      <div className="page">
        <SiteBlockAlertServer />
        <LoginAlertServer />
      </div>
      <SettingsClient sso={ssoEnabled()} />
    </>
  );
}
