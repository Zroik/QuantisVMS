<template>
  <SwitchRoot
    :model-value="modelValue"
    @update:model-value="$emit('update:modelValue', $event)"
    :disabled="disabled"
    :aria-label="ariaLabel"
    class="peer relative inline-flex h-6 w-10 shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1d5bbf] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-[#1c743e] data-[state=unchecked]:bg-zinc-300 dark:data-[state=unchecked]:bg-zinc-700 after:content-[''] after:absolute after:-inset-y-2.5 after:-inset-x-1"
  >
    <SwitchThumb
      class="pointer-events-none block h-4 w-4 rounded-full bg-white transition-transform data-[state=checked]:translate-x-4.5 data-[state=unchecked]:translate-x-0.5"
    />
  </SwitchRoot>
</template>

<script setup lang="ts">
import { SwitchRoot, SwitchThumb } from "reka-ui";

defineProps<{
  modelValue?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
}>();

defineEmits<{
  (e: "update:modelValue", value: boolean): void;
}>();
</script>
