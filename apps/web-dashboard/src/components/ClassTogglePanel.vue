<template>
  <div class="flex flex-col space-y-4">
    <!-- Header with active class count & reset -->
    <div class="flex items-center justify-between pb-2 border-b border-zinc-200/80 dark:border-zinc-800/80">
      <div>
        <h4 class="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{{ $t('toggle.title') }}</h4>
        <p class="text-xs text-zinc-600 dark:text-zinc-400">{{ $t('toggle.subtitle') }}</p>
      </div>
      <div class="flex items-center space-x-2">
        <Badge variant="default">
          <span class="tabular-nums">{{ activeClasses.length }}</span>&nbsp;{{ $t('toggle.activeCount') }}
        </Badge>
        <Button
          v-if="authStore.isAdmin"
          variant="ghost"
          size="sm"
          :aria-label="$t('toggle.resetDefaults')"
          @click="resetToDefaults"
        >
          {{ $t('toggle.resetDefaults') }}
        </Button>
      </div>
    </div>

    <div
      v-if="saveError"
      role="alert"
      class="px-3 py-2 rounded-lg text-xs font-semibold bg-[#fdecea] dark:bg-[#451513] text-[#a61d17] dark:text-[#fecaca] border border-[#f5c2c0] dark:border-[#732320]"
    >
      {{ saveError }}
    </div>

    <!-- Confidence Slider Row -->
    <div class="p-3.5 rounded-xl border border-zinc-200/80 dark:border-zinc-800/80 bg-zinc-50 dark:bg-[#1C1C1E] flex flex-col space-y-2">
      <div class="flex items-center justify-between text-xs font-medium">
        <span class="text-zinc-700 dark:text-zinc-300">{{ $t('toggle.confidence') }}</span>
        <span class="tabular-nums font-mono text-zinc-900 dark:text-zinc-100 font-semibold">
          {{ (confidenceThreshold * 100).toFixed(0) }}%
        </span>
      </div>
      <Slider
        v-model="confidenceThreshold"
        :min="0.05"
        :max="0.95"
        :step="0.05"
        :disabled="!authStore.isAdmin"
        :aria-label="$t('toggle.confidence')"
        @update:model-value="onConfidenceChange"
      />
    </div>

    <!-- Grouped Preset Rows -->
    <div class="rounded-xl border border-zinc-200/80 dark:border-zinc-800/80 bg-white dark:bg-[#1C1C1E] overflow-hidden divide-y divide-zinc-100 dark:divide-zinc-800/60">
      <div
        v-for="grp in presetGroupRows"
        :key="grp.key"
        class="flex items-center justify-between p-3.5 hover:bg-zinc-50 dark:hover:bg-zinc-800/20 transition-colors"
      >
        <div class="flex flex-col pr-4">
          <span class="text-sm font-medium text-zinc-900 dark:text-zinc-100">{{ $t(grp.labelKey) }}</span>
          <span class="text-xs text-zinc-600 dark:text-zinc-400 font-mono">{{ grp.cocoHint }}</span>
        </div>
        <Switch
          :model-value="isGroupActive(grp.key)"
          :disabled="!authStore.isAdmin"
          :aria-label="$t(grp.labelKey)"
          @update:model-value="toggleGroup(grp.key, $event)"
        />
      </div>
    </div>

    <!-- Advanced Class Drawer Trigger -->
    <div class="flex items-center justify-between pt-1">
      <Button variant="outline" class="w-full" @click="isDrawerOpen = !isDrawerOpen">
        {{ $t('toggle.advancedDrawer') }} ({{ isDrawerOpen ? $t('common.close') : $t('toggle.classesCount80') }})
      </Button>
    </div>

    <!-- Searchable Advanced Class Drawer (COCO 80) -->
    <div
      v-if="isDrawerOpen"
      class="p-4 rounded-xl border border-zinc-200/80 dark:border-zinc-800/80 bg-zinc-50 dark:bg-[#1C1C1E] flex flex-col space-y-3"
    >
      <Input
        v-model="searchQuery"
        :placeholder="$t('toggle.searchClasses')"
      />

      <div class="max-h-56 overflow-y-auto space-y-1 pr-1 divide-y divide-zinc-200/60 dark:divide-zinc-800/60">
        <div
          v-for="cls in filteredClasses"
          :key="cls.id"
          class="flex items-center justify-between py-2 text-xs"
        >
          <span class="text-zinc-800 dark:text-zinc-200 font-medium">
            <span class="tabular-nums font-mono text-zinc-600 dark:text-zinc-400 mr-2">#{{ cls.id }}</span>
            {{ cls.name }}
          </span>
          <Switch
            :model-value="activeClasses.includes(cls.id)"
            :disabled="!authStore.isAdmin"
            :aria-label="cls.name"
            @update:model-value="toggleClass(cls.id, $event)"
          />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onUnmounted } from "vue";
import Switch from "./ui/Switch.vue";
import Slider from "./ui/Slider.vue";
import Button from "./ui/Button.vue";
import Badge from "./ui/Badge.vue";
import Input from "./ui/Input.vue";
import { useAuthStore } from "../stores/auth.js";
import { useCamerasStore } from "../stores/cameras.js";
import { useI18n } from "../i18n/index.js";
import { ALL_COCO_CLASSES } from "../data/cocoClasses.js";

const props = defineProps<{
  cameraId: number;
  initialClasses?: number[];
  initialConfidence?: number;
}>();

const emit = defineEmits<{
  (e: "change", classes: number[], confidence: number): void;
}>();

const { t } = useI18n();
const authStore = useAuthStore();
const camerasStore = useCamerasStore();
const isDrawerOpen = ref<boolean>(false);
const searchQuery = ref<string>("");
const saveError = ref<string>("");

const PRESET_GROUPS: Record<string, number[]> = {
  person: [0],
  vehicles: [1, 2, 3, 5, 7],
  pets: [14, 15, 16],
  luggage: [24, 25, 26, 28],
  sharpDangerous: [34, 39, 43, 76],
  devices: [62, 63, 64, 66, 67],
};

const presetGroupRows = [
  { key: "person", labelKey: "toggle.person", cocoHint: "COCO #0" },
  { key: "vehicles", labelKey: "toggle.vehicles", cocoHint: "COCO #1, #2, #3, #5, #7" },
  { key: "pets", labelKey: "toggle.pets", cocoHint: "COCO #14, #15, #16" },
  { key: "luggage", labelKey: "toggle.luggage", cocoHint: "COCO #24, #25, #26, #28" },
  { key: "sharpDangerous", labelKey: "toggle.sharpDangerous", cocoHint: "COCO #34, #39, #43, #76" },
  { key: "devices", labelKey: "toggle.devices", cocoHint: "COCO #62, #63, #64, #66, #67" },
];

const DEFAULT_CLASSES = [0, 1, 2, 3, 5, 7, 14, 15, 16];

const activeClasses = ref<number[]>(props.initialClasses ? [...props.initialClasses] : [...DEFAULT_CLASSES]);
const confidenceThreshold = ref<number>(props.initialConfidence ?? 0.35);
const lastCommittedClasses = ref<number[]>([...activeClasses.value]);
const lastCommittedConfidence = ref<number>(confidenceThreshold.value);

watch(
  () => props.initialClasses,
  (next) => {
    if (Array.isArray(next)) {
      activeClasses.value = [...next];
      lastCommittedClasses.value = [...next];
    }
  },
  { deep: true }
);
watch(
  () => props.initialConfidence,
  (next) => {
    if (typeof next === "number" && Number.isFinite(next)) {
      confidenceThreshold.value = next;
      lastCommittedConfidence.value = next;
    }
  }
);

const filteredClasses = computed(() => {
  const q = searchQuery.value.toLowerCase().trim();
  if (!q) return ALL_COCO_CLASSES;
  return ALL_COCO_CLASSES.filter((c) => c.name.toLowerCase().includes(q) || String(c.id).includes(q));
});

const isGroupActive = (groupName: string): boolean => {
  const ids = PRESET_GROUPS[groupName] || [];
  return ids.every((id) => activeClasses.value.includes(id));
};

const commitChanges = async () => {
  if (!authStore.isAdmin) return;
  saveError.value = "";
  const prevClasses = [...lastCommittedClasses.value];
  const prevConf = lastCommittedConfidence.value;
  const nextClasses = [...activeClasses.value];
  const nextConf = confidenceThreshold.value;

  emit("change", nextClasses, nextConf);
  if (props.cameraId) {
    const ok = await camerasStore.updateCameraClasses(props.cameraId, nextClasses, nextConf);
    if (!ok) {
      activeClasses.value = prevClasses;
      confidenceThreshold.value = prevConf;
      saveError.value = t("toggle.saveFailed");
      emit("change", prevClasses, prevConf);
      return;
    }
    lastCommittedClasses.value = nextClasses;
    lastCommittedConfidence.value = nextConf;
  }
};

const toggleGroup = (groupName: string, state: boolean) => {
  if (!authStore.isAdmin) return;
  const ids = PRESET_GROUPS[groupName] || [];
  if (state) {
    const set = new Set([...activeClasses.value, ...ids]);
    activeClasses.value = Array.from(set).sort((a, b) => a - b);
  } else {
    activeClasses.value = activeClasses.value.filter((id) => !ids.includes(id));
  }
  void commitChanges();
};

const toggleClass = (classId: number, state: boolean) => {
  if (!authStore.isAdmin) return;
  if (state) {
    if (!activeClasses.value.includes(classId)) {
      activeClasses.value = [...activeClasses.value, classId].sort((a, b) => a - b);
    }
  } else {
    activeClasses.value = activeClasses.value.filter((id) => id !== classId);
  }
  void commitChanges();
};

let confidenceDebounceTimer: ReturnType<typeof setTimeout> | null = null;
const onConfidenceChange = (val: number) => {
  if (!authStore.isAdmin) return;
  confidenceThreshold.value = val;
  if (confidenceDebounceTimer) clearTimeout(confidenceDebounceTimer);
  confidenceDebounceTimer = setTimeout(() => {
    void commitChanges();
  }, 300);
};

const resetToDefaults = () => {
  if (!authStore.isAdmin) return;
  activeClasses.value = [...DEFAULT_CLASSES];
  confidenceThreshold.value = 0.35;
  void commitChanges();
};

onUnmounted(() => {
  if (confidenceDebounceTimer) clearTimeout(confidenceDebounceTimer);
});
</script>
