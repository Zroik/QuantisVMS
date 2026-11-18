import { createRouter, createWebHistory, type RouteRecordRaw } from "vue-router";
import AppLayout from "../components/AppLayout.vue";
import { apiClient } from "../services/apiClient.js";
import { useAuthStore } from "../stores/auth.js";

const LoginView = () => import("../views/LoginView.vue");
const LiveMatrixView = () => import("../views/LiveMatrixView.vue");
const TimelineView = () => import("../views/TimelineView.vue");
const HardwareMonitorView = () => import("../views/HardwareMonitorView.vue");
const VmafTelemetryView = () => import("../views/vmaf/VmafTelemetryView.vue");
const ConfigurationShell = () => import("../views/configuration/ConfigurationShell.vue");

export const routes: RouteRecordRaw[] = [
  {
    path: "/login",
    name: "login",
    component: LoginView,
    meta: { guestOnly: true },
  },
  {
    path: "/",
    component: AppLayout,
    meta: { requiresAuth: true },
    children: [
      {
        path: "",
        redirect: "/live",
      },
      {
        path: "live",
        name: "live",
        component: LiveMatrixView,
      },
      {
        path: "matrix",
        redirect: "/live",
      },
      {
        path: "playback",
        name: "playback",
        component: TimelineView,
      },
      {
        path: "timeline",
        redirect: "/playback",
      },
      {
        path: "monitor",
        name: "monitor",
        component: HardwareMonitorView,
      },
      {
        path: "hardware",
        redirect: "/monitor",
      },
      {
        path: "vmaf",
        name: "vmaf-telemetry",
        component: VmafTelemetryView,
        meta: { requiresAuth: true },
      },
      {
        path: "configuration",
        name: "configuration",
        component: ConfigurationShell,
        meta: { requiresAuth: true, requiresAdmin: true },
      },
      {
        path: "settings",
        redirect: "/configuration",
      },
    ],
  },
  {
    path: "/:pathMatch(.*)*",
    redirect: "/live",
  },
];

export const router = createRouter({
  history: createWebHistory(),
  routes,
});

apiClient.setOnSessionExpired(() => {
  if (router.currentRoute.value.name !== "login") {
    void router.replace({ name: "login" });
  }
});

router.beforeEach(async (to, _from, next) => {
  const authStore = useAuthStore();
  if (!authStore.token) {
    await authStore.refreshAccessToken();
  }

  if (to.meta.requiresAuth) {
    if (!authStore.token) {
      return next({ name: "login" });
    }
    if (!authStore.user) {
      const ok = await authStore.fetchCurrentUser();
      if (!ok) {
        authStore.clearAuth();
        return next({ name: "login" });
      }
    }
    if (to.meta.requiresAdmin && !authStore.isAdmin) {
      return next({ name: "live" });
    }
    return next();
  }

  if (to.meta.guestOnly && authStore.token) {
    return next({ name: "live" });
  }

  next();
});
