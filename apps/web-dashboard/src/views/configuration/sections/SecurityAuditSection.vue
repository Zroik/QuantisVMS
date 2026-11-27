<template>
  <section class="cfg-sec cfg-paired">
    <article class="card">
      <div class="ch">
        <span class="ico" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /></svg>
        </span>
        <div>
          <h2>{{ i18n.t("cfg.security.cardTitle") }}</h2>
          <p>{{ i18n.t("cfg.security.cardDesc") }}</p>
        </div>
        <div class="q-own-group">
          <Badge variant="success">{{ i18n.t("cfg.ownership.liveRuntime") }}</Badge>
          <span class="pill">{{ i18n.t("cfg.security.auditActiveBadge") }}</span>
        </div>
      </div>

      <div class="q-two-col">
        <div class="q-field">
          <label for="sec-access-min">{{ i18n.t("cfg.security.jwtAccessMin") }}</label>
          <input id="sec-access-min" v-model.number="draft.security.jwtAccessExpiryMin" type="number" min="5" max="1440" class="q-input mono" />
        </div>
        <div class="q-field">
          <label for="sec-refresh-days">{{ i18n.t("cfg.security.jwtRefreshDays") }}</label>
          <input id="sec-refresh-days" v-model.number="draft.security.jwtRefreshExpiryDays" type="number" min="1" max="365" class="q-input mono" />
        </div>
      </div>

      <div class="q-ro-strip">
        <div><small>{{ i18n.t("cfg.security.credentialCipher") }}</small><b class="mono">AES-256-GCM</b></div>
        <div><small>{{ i18n.t("cfg.security.auditStorage") }}</small><b>{{ i18n.t("cfg.security.mysqlPersistent") }}</b></div>
        <Badge variant="secondary">{{ i18n.t("cfg.ownership.deploymentManaged") }}</Badge>
      </div>
    </article>

    <article class="card">
      <div class="ch">
        <span class="ico" aria-hidden="true">
          <svg viewBox="0 0 24 24"><rect x="3" y="11" width="18" height="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" /></svg>
        </span>
        <div>
          <h2>{{ i18n.t("cfg.security.passwordTitle") }}</h2>
          <p>{{ i18n.t("cfg.security.passwordDesc") }}</p>
        </div>
      </div>

      <form class="q-two-col" @submit.prevent="changePassword">
        <div class="q-field">
          <label for="cur-pass">{{ i18n.t("cfg.security.currentPassword") }}</label>
          <input id="cur-pass" v-model="curPass" type="password" class="q-input" required autocomplete="current-password" />
        </div>
        <div class="q-field">
          <label for="new-pass">{{ i18n.t("cfg.security.newPassword") }}</label>
          <input id="new-pass" v-model="newPass" type="password" class="q-input" minlength="8" maxlength="128" required autocomplete="new-password" />
        </div>
        <div class="q-pass-actions">
          <button type="submit" class="btn o" :disabled="updatingPass">
            {{ updatingPass ? i18n.t("cfg.actions.saving") : i18n.t("cfg.security.updatePassBtn") }}
          </button>
        </div>
      </form>
      <p v-if="passFeedback" :class="['q-msg', passOk ? 'ok' : 'err']">{{ passFeedback }}</p>
    </article>

    <article class="card cfg-wide">
      <div class="ch">
        <div>
          <h2>{{ i18n.t("cfg.security.opsTitle") }}</h2>
          <p>{{ i18n.t("cfg.security.opsDesc") }}</p>
        </div>
        <div class="q-ops-btns">
          <button type="button" class="btn o" @click="exportConfigJson">{{ i18n.t("cfg.security.exportBtn") }}</button>
          <label class="btn o q-file-btn">
            {{ i18n.t("cfg.security.importBtn") }}
            <input type="file" accept="application/json,.json" class="sr-only" @change="onImportFile" />
          </label>
          <button type="button" class="btn danger" @click="confirmResetOpen = true">
            {{ i18n.t("cfg.security.factoryResetBtn") }}
          </button>
          <button type="button" class="btn danger" @click="openFullReset">
            {{ i18n.t("cfg.security.fullResetBtn") }}
          </button>
        </div>
      </div>

      <div class="q-table-wrap">
        <table class="q-table">
          <thead>
            <tr>
              <th scope="col">{{ i18n.t("cfg.security.colTime") }}</th>
              <th scope="col">{{ i18n.t("cfg.security.colUser") }}</th>
              <th scope="col">{{ i18n.t("cfg.security.colAction") }}</th>
              <th scope="col">{{ i18n.t("cfg.security.colTarget") }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="auditLogs.length === 0">
              <td colspan="4" class="q-empty-td">{{ i18n.t("cfg.security.noAuditLogs") }}</td>
            </tr>
            <tr v-for="log in auditLogs" :key="log.id">
              <td class="mono">{{ formatDateTime(log.timestamp) }}</td>
              <td>{{ log.user }}</td>
              <td class="mono">{{ log.action }}</td>
              <td>{{ log.target }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </article>

    <ConfirmDialog
      :open="confirmResetOpen"
      :title="i18n.t('cfg.security.resetConfirmTitle')"
      :description="i18n.t('cfg.security.resetConfirmDesc')"
      :confirm-label="i18n.t('cfg.security.factoryResetBtn')"
      :cancel-label="i18n.t('cfg.actions.cancel')"
      :loading="isSaving"
      destructive
      @cancel="confirmResetOpen = false"
      @confirm="executeFactoryReset"
    />
    <ModalDialog
      :open="fullResetOpen"
      title-id="q-full-reset-title"
      initial-focus-selector=".q-full-reset-cancel"
      @close="closeFullReset"
    >
      <section class="q-full-reset">
        <h2 id="q-full-reset-title">{{ i18n.t("cfg.security.fullResetBtn") }}</h2>
        <p>{{ i18n.t("cfg.security.fullResetDesc") }}</p>
        <fieldset v-if="!fullResetCommand">
          <legend>{{ i18n.t("cfg.security.fullResetFootage") }}</legend>
          <label>
            <input v-model="fullResetChoice" type="radio" name="reset-footage" value="keep" @change="fullResetTyped = ''" />
            {{ i18n.t("cfg.security.fullResetKeep") }}
          </label>
          <label>
            <input v-model="fullResetChoice" type="radio" name="reset-footage" value="delete" @change="fullResetTyped = ''" />
            {{ i18n.t("cfg.security.fullResetDelete") }}
          </label>
        </fieldset>
        <label v-if="fullResetPhrase && !fullResetCommand">
          {{ i18n.t("cfg.security.fullResetType", { phrase: fullResetPhrase }) }}
          <input v-model="fullResetTyped" type="text" class="q-input" autocomplete="off" spellcheck="false" />
        </label>
        <label v-if="fullResetCommand">
          {{ i18n.t("cfg.security.fullResetHost") }}
          <input ref="fullResetOutput" :value="fullResetCommand" type="text" class="q-input mono" readonly @focus="selectHostCommand" />
        </label>
        <div class="q-ops-btns">
          <button type="button" class="btn o q-full-reset-cancel" @click="closeFullReset">
            {{ i18n.t(fullResetCommand ? "cfg.security.fullResetClose" : "cfg.actions.cancel") }}
          </button>
          <button v-if="!fullResetCommand" type="button" class="btn danger"
            :disabled="!fullResetPhrase || fullResetTyped !== fullResetPhrase" @click="prepareFullReset">
            {{ i18n.t("cfg.security.fullResetPrepare") }}
          </button>
        </div>
      </section>
    </ModalDialog>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from "vue";
import Badge from "../../../components/ui/Badge.vue";
import ConfirmDialog from "../../../components/ui/ConfirmDialog.vue";
import ModalDialog from "../../../components/ui/ModalDialog.vue";
import { useI18n } from "../../../i18n/index.js";
import { useSystemConfig } from "../../../modules/config/useSystemConfig.js";
import { useDateTimeFormat } from "../../../modules/datetime/useDateTimeFormat.js";
import { apiClient } from "../../../services/apiClient.js";
import { useAuthStore } from "../../../stores/auth.js";

const emit = defineEmits<{ (e: "toast", message: string): void }>();

const i18n = useI18n();
const authStore = useAuthStore();
const { draft, saved, isSaving, resetToFactory, applyImportedJson } = useSystemConfig();
const { formatDateTime } = useDateTimeFormat();

const auditLogs = ref<any[]>([]);
const curPass = ref("");
const newPass = ref("");
const updatingPass = ref(false);
const passOk = ref(false);
const passFeedback = ref("");
const confirmResetOpen = ref(false);
const fullResetOpen = ref(false);
const fullResetChoice = ref<"" | "keep" | "delete">("");
const fullResetTyped = ref("");
const fullResetCommand = ref("");
const fullResetOutput = ref<HTMLInputElement | null>(null);
const fullResetPhrase = computed(() => {
  if (fullResetChoice.value === "keep") return "RESET QUANTIS";
  if (fullResetChoice.value === "delete") return "RESET QUANTIS AND DELETE VIDEO";
  return "";
});

function openFullReset(): void {
  fullResetOpen.value = true;
}

function closeFullReset(): void {
  fullResetOpen.value = false;
  fullResetChoice.value = "";
  fullResetTyped.value = "";
  fullResetCommand.value = "";
}

async function prepareFullReset(): Promise<void> {
  const phrase = fullResetPhrase.value;
  if (!phrase || fullResetTyped.value !== phrase) return;
  const option = fullResetChoice.value === "keep" ? "--keep-video" : "--delete-video";
  fullResetCommand.value = `node scripts/full-factory-reset.mjs ${option} --confirm "${phrase}"`;
  await nextTick();
  fullResetOutput.value?.focus();
}

function selectHostCommand(event: FocusEvent): void {
  (event.currentTarget as HTMLInputElement).select();
}

async function loadAuditLogs(): Promise<void> {
  try {
    const res = await apiClient.request<{ logs: any[] }>("/api/config/audit-logs");
    auditLogs.value = res.logs || [];
  } catch {}
}

async function changePassword(): Promise<void> {
  updatingPass.value = true;
  passFeedback.value = "";
  try {
    const res = await apiClient.request<{ accessToken?: string }>("/api/auth/update-password", {
      method: "POST",
      body: { currentPassword: curPass.value, password: newPass.value },
    });
    if (res?.accessToken) {
      authStore.setTokens(res.accessToken);
    }
    curPass.value = "";
    newPass.value = "";
    passOk.value = true;
    passFeedback.value = i18n.t("cfg.security.passUpdated");
    await loadAuditLogs();
  } catch (err: any) {
    passOk.value = false;
    passFeedback.value = err?.message || i18n.t("cfg.security.passFailed");
  } finally {
    updatingPass.value = false;
  }
}

function exportConfigJson(): void {
  const blob = new Blob([JSON.stringify(saved.value, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `quantis-config-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

async function onImportFile(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    applyImportedJson(text);
    emit("toast", i18n.t("cfg.security.importLoaded"));
  } catch {
    emit("toast", i18n.t("cfg.security.importFailed"));
  } finally {
    input.value = "";
  }
}

async function executeFactoryReset(): Promise<void> {
  if (isSaving.value) return;
  const ok = await resetToFactory();
  confirmResetOpen.value = false;
  if (ok) {
    emit("toast", i18n.t("cfg.security.resetDone"));
    await loadAuditLogs();
  }
}

defineExpose({
  isModalOpen: () => confirmResetOpen.value || fullResetOpen.value,
  closeModal: () => {
    confirmResetOpen.value = false;
    closeFullReset();
  },
  reloadAudit: loadAuditLogs,
});
onMounted(() => void loadAuditLogs());
</script>

<style scoped>
.q-full-reset { display: grid; gap: 14px; width: min(560px, calc(100vw - 32px)); padding: 20px; border-radius: 12px; background: var(--raised); color: var(--tx); }
.q-full-reset h2, .q-full-reset p { margin: 0; }
.q-full-reset label { display: block; }
.q-full-reset fieldset { display: grid; gap: 8px; }
.q-full-reset .q-input { display: block; width: 100%; margin-top: 6px; }
.cfg-sec { display: grid; gap: 16px; }
.q-two-col { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap: 14px; }
.q-field { display: grid; gap: 6px; }
.q-field label { font-size: var(--fs-xs); font-weight: 600; color: var(--mu); }
.q-input { width: 100%; min-height: 44px; padding: 0 12px; border-radius: 12px; border: 1px solid var(--line); background: var(--raised); color: var(--tx); }
.q-ro-strip { margin-top: 14px; display: flex; align-items: center; justify-content: space-between; gap: 24px; flex-wrap: wrap; padding: 12px 14px; border-radius: 14px; border: 1px solid var(--line); background: var(--raised); }
.q-own-group { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.q-ro-strip small { display: block; font-size: var(--fs-xs); color: var(--mu); }
.q-pass-actions { display: flex; align-items: flex-end; }
.q-msg { margin-top: 10px; font-size: var(--fs-sm); font-weight: 600; }
.q-msg.ok { color: var(--good); }
.q-msg.err { color: var(--crit); }
.q-ops-btns { display: flex; gap: 8px; flex-wrap: wrap; }
.q-file-btn { cursor: pointer; }
.q-table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: 14px; background: var(--raised); }
.q-table { width: 100%; border-collapse: collapse; font-size: var(--fs-sm); }
.q-table th, .q-table td { padding: 10px 12px; text-align: left; border-bottom: 1px solid var(--line); }
.q-table th { font-size: var(--fs-xs); color: var(--mu); font-weight: 600; }
.q-empty-td { text-align: center; color: var(--mu); padding: 18px; }
.btn { min-height: 44px; }
.btn.danger { background: #c42b23; color: #ffffff; }
</style>
