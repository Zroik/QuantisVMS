<template>
  <dialog
    ref="dialogRef"
    class="q-native-dialog"
    :aria-labelledby="titleId"
    @cancel="onCancel"
    @click="onBackdropClick"
  >
    <div class="q-native-dialog-content">
      <slot />
    </div>
  </dialog>
</template>

<script setup lang="ts">
import { ref, watch, nextTick, onUnmounted } from "vue";

const props = withDefaults(
  defineProps<{
    open: boolean;
    titleId?: string;
    closeOnBackdrop?: boolean;
    initialFocusSelector?: string;
  }>(),
  {
    closeOnBackdrop: true,
  }
);

const emit = defineEmits<{
  (e: "close"): void;
}>();

const dialogRef = ref<HTMLDialogElement | null>(null);
let previouslyFocusedElement: HTMLElement | null = null;

function onCancel(e: Event): void {
  e.preventDefault();
  emit("close");
}

function onBackdropClick(e: MouseEvent): void {
  if (!props.closeOnBackdrop || !dialogRef.value) return;
  const rect = dialogRef.value.getBoundingClientRect();
  const isInDialog =
    rect.top <= e.clientY &&
    e.clientY <= rect.top + rect.height &&
    rect.left <= e.clientX &&
    e.clientX <= rect.left + rect.width;

  if (!isInDialog) {
    emit("close");
  }
}

watch(
  () => props.open,
  async (isOpen) => {
    await nextTick();
    const dialog = dialogRef.value;
    if (!dialog) return;

    if (isOpen) {
      if (!dialog.open) {
        previouslyFocusedElement = (document.activeElement as HTMLElement) || null;
        if (typeof dialog.showModal === "function") {
          dialog.showModal();
        } else {
          dialog.setAttribute("open", "true");
        }
        await nextTick();
        if (props.initialFocusSelector) {
          const target = dialog.querySelector<HTMLElement>(props.initialFocusSelector);
          if (target) {
            target.focus();
            return;
          }
        }
        const firstFocusable = dialog.querySelector<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        );
        firstFocusable?.focus();
      }
    } else {
      if (dialog.open) {
        if (typeof dialog.close === "function") {
          dialog.close();
        } else {
          dialog.removeAttribute("open");
        }
      }
      if (previouslyFocusedElement && document.contains(previouslyFocusedElement)) {
        previouslyFocusedElement.focus();
      }
      previouslyFocusedElement = null;
    }
  },
  { immediate: true }
);

onUnmounted(() => {
  if (dialogRef.value?.open) {
    if (typeof dialogRef.value.close === "function") {
      dialogRef.value.close();
    } else {
      dialogRef.value.removeAttribute("open");
    }
  }
  if (previouslyFocusedElement && document.contains(previouslyFocusedElement)) {
    previouslyFocusedElement.focus();
  }
});
</script>

<style scoped>
.q-native-dialog {
  border: none;
  background: transparent;
  padding: 0;
  max-width: 100vw;
  max-height: 100vh;
  margin: auto;
  overflow: visible;
}

.q-native-dialog::backdrop {
  background: rgba(10, 10, 10, 0.62);
}

.q-native-dialog[open] {
  display: grid;
  place-items: center;
}

.q-native-dialog-content {
  max-height: calc(100dvh - 32px);
  overflow-y: auto;
}
</style>
