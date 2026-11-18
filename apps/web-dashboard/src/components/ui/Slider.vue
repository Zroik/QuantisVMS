<template>
  <SliderRoot
    :model-value="[modelValue]"
    @update:model-value="onUpdate"
    :min="props.min ?? 0"
    :max="props.max ?? 100"
    :step="props.step ?? 1"
    :disabled="disabled"
    class="relative flex min-h-[36px] w-full touch-none select-none items-center"
  >
    <SliderTrack class="relative h-1.5 w-full grow overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800">
      <SliderRange class="absolute h-full bg-[#1d5bbf] dark:bg-[#6aa6ee]" />
    </SliderTrack>
    <SliderThumb
      class="block h-5 w-5 rounded-full border border-zinc-300 dark:border-zinc-600 bg-white transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1d5bbf] disabled:pointer-events-none disabled:opacity-50 cursor-pointer"
      :aria-label="ariaLabel || 'Slider'"
    />
  </SliderRoot>
</template>

<script setup lang="ts">
import { SliderRoot, SliderTrack, SliderRange, SliderThumb } from "reka-ui";

const props = defineProps<{
  modelValue: number;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean;
  ariaLabel?: string;
}>();

const emit = defineEmits<{
  (e: "update:modelValue", val: number): void;
}>();

const onUpdate = (val?: number[]) => {
  if (val && val.length > 0) {
    emit("update:modelValue", val[0]!);
  }
};
</script>
