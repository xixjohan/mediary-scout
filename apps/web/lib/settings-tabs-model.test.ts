import { describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS_TAB,
  OBSERVED_SETTINGS_TABS,
  SETTINGS_TABS,
  resolveSettingsTab,
  settingsTabQuery,
} from "../features/settings-system/core/settings-tabs-model";

describe("resolveSettingsTab", () => {
  it("已知 tab 原样返回", () => {
    expect(resolveSettingsTab("patrol", false)).toBe("patrol");
    expect(resolveSettingsTab("services", false)).toBe("services");
    expect(resolveSettingsTab("account", false)).toBe("account");
  });

  it("remote 仅在远程访问 tab 可见时可达，否则回落默认", () => {
    expect(resolveSettingsTab("remote", { remote: true })).toBe("remote");
    expect(resolveSettingsTab("remote", { remote: false })).toBe("drives");
    // 未给出 remote 可见性 → fail-closed（隐藏态与 tablist 一致）
    expect(resolveSettingsTab("remote", {})).toBe("drives");
  });

  it("未知/缺失 → 默认 drives", () => {
    expect(resolveSettingsTab(null, false)).toBe(DEFAULT_SETTINGS_TAB);
    expect(resolveSettingsTab(undefined, false)).toBe("drives");
    expect(resolveSettingsTab("nonsense", false)).toBe("drives");
  });

  it("account 为原生常驻核心 tab，即使无观察可见性传入亦稳定可达", () => {
    expect(resolveSettingsTab("account", {})).toBe("account");
    expect(resolveSettingsTab("account", false)).toBe("account");
  });

  it("legacy 锚点 hash 映射到 account（tab 参数缺失时）", () => {
    expect(resolveSettingsTab(null, false, "#accounts")).toBe("account");
    expect(resolveSettingsTab(null, false, "#roles")).toBe("account");
    // 显式 tab 参数优先于 hash
    expect(resolveSettingsTab("patrol", false, "#accounts")).toBe("patrol");
  });

  it("`#password` 不再映射到 account：改密表单已迁到独立 /account 页", () => {
    // 仍映射会把人送到 /settings 里一个不存在的锚点（403 或静默落空）。
    expect(resolveSettingsTab(null, false, "#password")).toBe(DEFAULT_SETTINGS_TAB);
  });
});

describe("settingsTabQuery", () => {
  it("写 tab 且保留既有参数（w 工作区）", () => {
    expect(settingsTabQuery(new URLSearchParams("w=abc"), "patrol")).toBe("tab=patrol&w=abc");
  });
  it("默认 tab 时删掉 tab 参数保持 URL 干净", () => {
    expect(settingsTabQuery(new URLSearchParams("tab=patrol&w=abc"), "drives")).toBe("w=abc");
  });
});

describe("update tab", () => {
  it("is listed after 巡检与通知", () => {
    const ids = SETTINGS_TABS.map((tab) => tab.id);
    expect(ids.indexOf("update")).toBeGreaterThan(ids.indexOf("patrol"));
  });
  it("is observed: a deep link falls back to drives until its slot renders", () => {
    expect(resolveSettingsTab("update", {})).toBe("drives");
    expect(resolveSettingsTab("update", { update: true })).toBe("update");
  });
});

describe("SETTINGS_TABS", () => {
  it("七个 tab、顺序与标签固定", () => {
    expect(SETTINGS_TABS.map((tab) => tab.id)).toEqual([
      "drives",
      "services",
      "preferences",
      "patrol",
      "account",
      "remote",
      "update",
    ]);
    expect(SETTINGS_TABS.map((tab) => tab.label)).toEqual([
      "网盘",
      "资源与服务",
      "获取偏好",
      "巡检与通知",
      "账号与用户",
      "远程访问",
      "更新",
    ]);
  });

  it("受观察（内容为空即隐藏）的 tab 仅为 remote + update，账号原生常驻", () => {
    expect([...OBSERVED_SETTINGS_TABS]).toEqual(["remote", "update"]);
  });
});
