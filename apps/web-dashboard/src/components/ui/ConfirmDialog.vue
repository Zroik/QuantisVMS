<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="q-modal-backdrop"
      @mousedown.self="$emit('cancel')"
    >
      <div
        ref="dialogRef"
        class="q-modal-panel"
        role="dialog"
        aria-modal="true"
        :aria-labelledby="titleId"
        @keydown="onKeyDown"
      >
        <div class="q-modal-head">
          <h2 :id="titleId">{{ title }}</h2>
          <button
            type="button"
            class="q-icon-close"
            :aria-label="cancelLabel"
            @click="$emit('cancel')"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        <p class="q-modal-desc">{{ description }}</p>

        <div v-if="requireMatch" class="q-match-box">
          <label :for="inputId" class="q-match-label">
            {{ matchPrompt }}
            <code class="mono">{{ requireMatch }}</code>
          </label>
          <input
            :id="inputId"
            v-model="typedValue"
            type="text"
            class="q-input"
            autocomplete="off"
          />
        </div>

        <div class="q-modal-actions">
          <button type="button" class="btn o" @click="$emit('cancel')">
            {{ cancelLabel }}
          </button>
          <button
            type="button"
            :class="['btn', destructive ? 'danger' : 'p']"
            :disabled="Boolean(loading) || (Boolean(requireMatch) && typedValue.trim() !== requireMatch)"
            @click="$emit('confirm')"
          >
            {{ confirmLabel }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from "vue";

const props = defineProps<{
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  destructive?: boolean;
  loading?: boolean;
  requireMatch?: string;
  matchPrompt?: string;
}>();

const emit = defineEmits<{
  (e: "confirm"): void;
  (e: "cancel"): void;
}>();

const dialogRef = ref<HTMLElement | null>(null);
const typedValue = ref("");
const uid = Math.random().toString(36).slice(2, 8);
const titleId = `confirm-title-${uid}`;
const inputId = `confirm-input-${uid}`;

watch(
  () => props.open,
  async (isOpen) => {
    typedValue.value = "";
    if (isOpen) {
      await nextTick();
      const focusable = dialogRef.value?.querySelector<HTMLElement>(
        "input, button:not([disabled])"
      );
      focusable?.focus();
    }
  }
);

function onKeyDown(e: KeyboardEvent): void {
  if (e.key === "Escape") {
    e.stopPropagation();
    emit("cancel");
    return;
  }
  if (e.key === "Tab" && dialogRef.value) {
    const nodes = Array.from(
      dialogRef.value.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
    );
    if (nodes.length === 0) return;
    const first = nodes[0]!;
    const last = nodes[nodes.length - 1]!;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
}
</script>

<style scoped>
.q-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 90;
  background: rgba(10, 10, 10, 0.62);
  display: grid;
  place-items: center;
  padding: 16px;
}

.q-modal-panel {
  width: min(460px, 100%);
  background: var(--raised);
  color: var(--tx);
  border: 1px solid var(--line);
  border-radius: 20px;
  padding: 22px;
  box-shadow: var(--sh);
}

.q-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
}

.q-modal-head h2 {
  font-size: var(--fs-lg);
  font-weight: 700;
}

.q-icon-close {
  width: 44px;
  height: 44px;
  border-radius: 999px;
  display: grid;
  place-items: center;
  color: var(--mu);
}

.q-icon-close:hover {
  background: var(--well);
  color: var(--tx);
}

.q-icon-close svg {
  width: 18px;
  height: 18px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
}

.q-modal-desc {
  color: var(--mu);
  font-size: var(--fs-md);
  line-height: 1.5;
  margin-bottom: 18px;
}

.q-match-box {
  margin-bottom: 18px;
  display: grid;
  gap: 8px;
}

.q-match-label {
  font-size: var(--fs-sm);
  color: var(--tx);
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}

.q-match-label code {
  padding: 2px 8px;
  border-radius: 6px;
  background: var(--well);
  border: 1px solid var(--line);
}

.q-input {
  width: 100%;
  min-height: 44px;
  padding: 0 12px;
  border-radius: 12px;
  border: 1px solid var(--line);
  background: var(--glass);
  color: var(--tx);
  font: inherit;
}

.q-modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
}

.btn {
  min-height: 44px;
}

.btn.danger {
  background: #c42b23;
  color: #ffffff;
}

.btn.danger:disabled,
.btn.p:disabled {
  opacity: 0.45;
  pointer-events: none;
}
</style>
