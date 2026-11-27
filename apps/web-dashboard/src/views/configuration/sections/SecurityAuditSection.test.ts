import { afterEach, expect, it, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia } from "pinia";
import SecurityAuditSection from "./SecurityAuditSection.vue";
import { setLocale } from "../../../i18n/index.js";
import { apiClient } from "../../../services/apiClient.js";

afterEach(() => vi.restoreAllMocks());

it("prepares the correct host command only after selecting footage and typing the matching phrase", async () => {
  setLocale("en");
  const requests = vi.spyOn(apiClient, "request").mockResolvedValue({ logs: [] });
  const wrapper = mount(SecurityAuditSection, { attachTo: document.body, global: { plugins: [createPinia()] } });
  try {
    const operations = wrapper.get(".q-ops-btns");
    const buttons = operations.findAll("button");
    expect(buttons.map(button => button.text()).slice(-2)).toEqual(["Reset system settings", "Full factory reset"]);
    await buttons.at(-1)!.trigger("click");
    const modal = wrapper.get(".q-full-reset");
    const prepare = () => modal.findAll("button").find(button => button.text() === "Prepare host command")!;
    expect(prepare().attributes("disabled")).toBeDefined();
    await modal.get('input[value="keep"]').setValue(true);
    await modal.get('input[type="text"]').setValue("RESET QUANTIS");
    expect(prepare().attributes("disabled")).toBeUndefined();
    await modal.get('input[value="delete"]').setValue(true);
    expect((modal.get('input[type="text"]').element as HTMLInputElement).value).toBe("");
    await modal.get('input[type="text"]').setValue("RESET QUANTIS");
    expect(prepare().attributes("disabled")).toBeDefined();
    await modal.get('input[type="text"]').setValue("RESET QUANTIS AND DELETE VIDEO");
    await prepare().trigger("click");
    expect((modal.get("input[readonly]").element as HTMLInputElement).value)
      .toBe('node scripts/full-factory-reset.mjs --delete-video --confirm "RESET QUANTIS AND DELETE VIDEO"');

    await modal.get(".q-full-reset-cancel").trigger("click");
    await buttons.at(-1)!.trigger("click");
    expect(prepare().attributes("disabled")).toBeDefined();
    await modal.get('input[value="keep"]').setValue(true);
    await modal.get('input[type="text"]').setValue("RESET QUANTIS");
    await prepare().trigger("click");
    expect((modal.get("input[readonly]").element as HTMLInputElement).value)
      .toBe('node scripts/full-factory-reset.mjs --keep-video --confirm "RESET QUANTIS"');
    await flushPromises();
    expect(requests.mock.calls).toEqual([["/api/config/audit-logs"]]);
  } finally {
    wrapper.unmount();
  }
});

