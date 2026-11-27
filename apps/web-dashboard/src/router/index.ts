import { createRouter, createWebHistory, type RouteLocationNormalized, type RouteRecordRaw } from "vue-router";
import AppLayout from "../components/AppLayout.vue";
import { t } from "../i18n/index.js";
import { apiClient } from "../services/apiClient.js";
import { useAuthStore } from "../stores/auth.js";

const LoginView = () => import("../views/LoginView.vue");
const LiveMatrixView = () => import("../views/LiveMatrixView.vue");
const TimelineView = () => import("../views/TimelineView.vue");
const HardwareMonitorView = () => import("../views/HardwareMonitorView.vue");
const ProcessingMonitorView = () => import("../views/ProcessingMonitorView.vue");
const ConfigurationShell = () => import("../views/configuration/ConfigurationShell.vue");

export const routes: RouteRecordRaw[] = [
  {
    path: "/login",
    name: "login",
    component: LoginView,
    meta: { guestOnly: true, titleKey: "login.title" },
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
        meta: { titleKey: "nav.liveView" },
      },
      {
        path: "matrix",
        redirect: "/live",
      },
      {
        path: "playback",
        name: "playback",
        component: TimelineView,
        meta: { titleKey: "nav.playback" },
      },
      {
        path: "timeline",
        redirect: "/playback",
      },
      {
        path: "monitor",
        name: "monitor",
        component: HardwareMonitorView,
        meta: { titleKey: "nav.systemMonitor" },
      },
      {
        path: "hardware",
        redirect: "/monitor",
      },
      {
        path: "processes",
        name: "processes",
        component: ProcessingMonitorView,
        meta: { titleKey: "nav.processes" },
      },
      {
        path: "configuration",
        name: "configuration",
        component: ConfigurationShell,
        meta: { requiresAuth: true, requiresAdmin: true, titleKey: "nav.configuration" },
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

export function updateDocumentTitle(to?: RouteLocationNormalized | { meta?: { titleKey?: string } }): void {
  if (typeof document === "undefined") return;
  const target = to || router.currentRoute.value;
  const titleKey = target?.meta?.titleKey as string | undefined;
  if (titleKey) {
    const text = t(titleKey);
    if (text && text !== titleKey) {
      document.title = `${text} — Quantis`;
      return;
    }
  }
  document.title = "Quantis VMS";
}

if (typeof window !== "undefined") {
  (window as any).__vmsUpdateTitle = () => updateDocumentTitle();
}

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

  if (authStore.token && !authStore.user) {
    const ok = await authStore.fetchCurrentUser();
    if (!ok) {
      authStore.clearAuth();
    }
  }

  if (to.meta.requiresAuth) {
    if (!authStore.token) {
      return next({ name: "login" });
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

router.afterEach((to, from) => {
  updateDocumentTitle(to);

  // Manage focus on actual route transitions (W02)
  if (to.path !== from.path && typeof document !== "undefined") {
    requestAnimationFrame(() => {
      const heading = document.querySelector<HTMLElement>("main h1, main h2, [data-route-heading]");
      if (heading) {
        if (!heading.hasAttribute("tabindex")) {
          heading.setAttribute("tabindex", "-1");
        }
        heading.focus({ preventScroll: true });
      } else {
        const main = document.getElementById("main-content");
        main?.focus({ preventScroll: true });
      }
    });
  }
});

router.onError((error, to) => {
  if (/loading chunk|fetch dynamically imported module/i.test(error.message)) {
    if (typeof window !== "undefined") {
      window.location.assign(to.fullPath);
    }
  }
});
