<template>
  <button
    :type="type || 'button'"
    :disabled="disabled || loading"
    :class="[
      'relative inline-flex items-center justify-center font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1d5bbf] focus-visible:ring-offset-1 disabled:opacity-50 disabled:pointer-events-none rounded-lg cursor-pointer',
      sizeClasses[size || 'md'],
      variantClasses[variant || 'default'],
    ]"
  >
    <span
      v-if="loading"
      class="inline-block mr-1.5 h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent"
    ></span>
    <slot />
  </button>
</template>

<script setup lang="ts">
defineProps<{
  type?: "button" | "submit" | "reset";
  variant?: "default" | "secondary" | "outline" | "ghost" | "destructive" | "success";
  size?: "sm" | "md" | "lg";
  disabled?: boolean;
  loading?: boolean;
}>();

const sizeClasses = {
  sm: "min-h-[36px] px-3 text-xs after:content-[''] after:absolute after:-inset-y-1 after:inset-x-0 [@media(pointer:coarse)]:min-w-[44px]",
  md: "min-h-[44px] px-4 text-sm",
  lg: "min-h-[48px] px-5 text-sm",
};

const variantClasses = {
  default: "bg-[#1d5bbf] text-white hover:bg-[#184da3] active:bg-[#143f87]",
  secondary:
    "bg-zinc-100 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 hover:bg-zinc-200 dark:hover:bg-zinc-700",
  outline:
    "border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-[#1C1C1E] text-zinc-900 dark:text-zinc-100 hover:bg-zinc-50 dark:hover:bg-zinc-800",
  ghost: "text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800/60",
  destructive: "bg-[#c42b23] text-white hover:bg-[#a61d17] active:bg-[#8c1813]",
  success: "bg-[#1c743e] text-white hover:bg-[#165e32] active:bg-[#124d29]",
};
</script>
