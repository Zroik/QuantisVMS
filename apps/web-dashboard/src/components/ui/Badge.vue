<template>
  <span
    :class="[
      'inline-flex items-center rounded-md px-2 py-0.5 text-xs font-semibold tracking-wide tabular-nums border',
      variantClasses[variant || 'default'],
    ]"
  >
    <slot />
  </span>
</template>

<script setup lang="ts">
defineProps<{
  variant?: "default" | "success" | "warning" | "destructive" | "secondary" | "outline";
}>();

const variantClasses = {
  default:
    "bg-[#e8f1fd] dark:bg-[#172e54] text-[#184999] dark:text-[#bfdbfe] border-[#bcd4f2] dark:border-[#254b85]",
  success:
    "bg-[#e6f6ec] dark:bg-[#123822] text-[#165e32] dark:text-[#bbf7d0] border-[#b7e4c7] dark:border-[#1e5c38]",
  warning:
    "bg-[#fff3e0] dark:bg-[#3d2208] text-[#8a3c00] dark:text-[#fed7aa] border-[#fed7aa] dark:border-[#6c3c0e]",
  destructive:
    "bg-[#fdecea] dark:bg-[#451513] text-[#a61d17] dark:text-[#fecaca] border-[#f5c2c0] dark:border-[#732320]",
  secondary:
    "bg-zinc-100 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200 border-zinc-300 dark:border-zinc-700",
  outline: "bg-transparent text-zinc-800 dark:text-zinc-200 border-zinc-300 dark:border-zinc-700",
};
</script>
