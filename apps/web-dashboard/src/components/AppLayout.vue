<template>
  <div class="shell" :class="{ 'nav-collapsed': navCollapsed }">
    <!-- First-focusable Skip Link (W02) -->
    <a href="#main-content" class="skip-link">
      {{ i18n.t('nav.skipToContent') }}
    </a>

    <!-- Desktop Pinned Floating Sidebar Dock -->
    <aside class="side">
      <div class="dock">
        <button
          class="brand"
          type="button"
          :aria-expanded="!navCollapsed"
          aria-controls="quantis-navigation"
          :aria-label="navToggleLabel"
          :title="navToggleLabel"
          @click="toggleNavigation"
        >
          <img src="/quantis-symbol.png" alt="" class="mark" />
          <span class="brand-info">
            <b>Quantis</b>
            <small>{{ i18n.t('nav.brandSub') }}</small>
          </span>
          <ChevronLeft class="brand-chevron" aria-hidden="true" />
        </button>

        <button class="mobile-nav-toggle tb" type="button" :aria-expanded="!navCollapsed" aria-controls="quantis-navigation" :aria-label="navToggleLabel" :title="navToggleLabel" @click="toggleNavigation">
          <Menu aria-hidden="true" />
        </button>

        <div class="dock-content">
          <div class="dock-items">
            <!-- Sidebar Navigation Links -->
            <nav id="quantis-navigation" class="nav" :aria-label="i18n.t('nav.mainNavAria')">
              <router-link
                :to="{ name: 'live' }"
                :title="i18n.t('nav.liveView')"
                :aria-label="i18n.t('nav.liveView')"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z" />
                </svg>
                <span>{{ i18n.t('nav.liveView') }}</span>
                <i aria-hidden="true">{{ activeCameraCount }}</i>
              </router-link>

              <router-link
                :to="{ name: 'playback' }"
                :title="i18n.t('nav.playback')"
                :aria-label="i18n.t('nav.playback')"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l4 2" />
                </svg>
                <span>{{ i18n.t('nav.playback') }}</span>
              </router-link>

              <router-link
                :to="{ name: 'monitor' }"
                :title="i18n.t('nav.systemMonitor')"
                :aria-label="i18n.t('nav.systemMonitor')"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M6 6h12v12H6zM9 9h6v6H9zM9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" />
                </svg>
                <span>{{ i18n.t('nav.systemMonitor') }}</span>
              </router-link>

              <router-link
                :to="{ name: 'processes' }"
                :title="i18n.t('nav.processes')"
                :aria-label="i18n.t('nav.processes')"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M4 6h16M4 12h10M4 18h7M17 15l2 2 4-4" />
                </svg>
                <span>{{ i18n.t('nav.processes') }}</span>
              </router-link>

              <router-link
                v-if="authStore.isAdmin"
                :to="{ name: 'configuration' }"
                :title="i18n.t('nav.configuration')"
                :aria-label="i18n.t('nav.configuration')"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M12 9a3 3 0 100 6 3 3 0 000-6zM12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1" />
                </svg>
                <span>{{ i18n.t('nav.configuration') }}</span>
              </router-link>
            </nav>

            <!-- Bottom Tools (Language, Theme, Logout) -->
            <div class="tools">
              <button
                class="tb id"
                type="button"
                @click="toggleLang"
                :title="i18n.t('nav.lang')"
                :aria-label="`${i18n.t('nav.lang')}: ${i18n.locale.value.toUpperCase()}`"
              >
                <span class="tool-icon">{{ i18n.locale.value.toUpperCase() }}</span>
                <span class="tool-label">{{ i18n.t('nav.lang') }}</span>
              </button>

              <button
                class="tb"
                type="button"
                id="theme"
                @click="themeStore.toggleTheme"
                :title="i18n.t('nav.theme')"
                :aria-label="themeStore.theme === 'dark' ? `${i18n.t('nav.theme')}: ${i18n.t('nav.themeDark')}` : `${i18n.t('nav.theme')}: ${i18n.t('nav.themeLight')}`"
              >
                <span class="tool-icon" data-theme-icon>
                  <transition name="theme-icon" mode="out-in">
                    <svg v-if="themeStore.theme === 'dark'" key="dark" viewBox="0 0 24 24" aria-hidden="true">
                      <circle cx="12" cy="12" r="4" />
                      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M6.3 17.7l-1.4 1.4M19.1 4.9l-1.4 1.4" />
                    </svg>
                    <svg v-else key="light" viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
                    </svg>
                  </transition>
                </span>
                <span class="tool-label">{{ i18n.t('nav.theme') }}</span>
              </button>

              <button
                class="tb out"
                type="button"
                @click="handleLogout"
                :title="i18n.t('nav.logout')"
                :aria-label="i18n.t('nav.logout')"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="m16 17 5-5-5-5M21 12H9M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                </svg>
                <span class="tool-label">{{ i18n.t('nav.logout') }}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </aside>

    <!-- Main View Independent Scroll Container (W02) -->
    <main id="main-content" class="main-content" tabindex="-1">
      <router-view />
    </main>
  </div>
</template>

<script setup lang="ts">
import { ChevronLeft, Menu } from "lucide-vue-next";
import { computed, onMounted, onUnmounted, ref } from "vue";
import { useRouter } from "vue-router";
import { useAuthStore } from "../stores/auth.js";
import { useThemeStore } from "../stores/theme.js";
import { useSocketStore } from "../stores/socket.js";
import { useCamerasStore } from "../stores/cameras.js";
import { useSystemConfig } from "../modules/config/useSystemConfig.js";
import { useI18n, type SupportedLocale } from "../i18n/index.js";

const router = useRouter();
const authStore = useAuthStore();
const themeStore = useThemeStore();
const socketStore = useSocketStore();
const camerasStore = useCamerasStore();
const { loadPublicUiConfig } = useSystemConfig();
const i18n = useI18n();
const navCollapsed = ref(localStorage.getItem("quantis.navCollapsed") === "true");
const navToggleLabel = computed(() =>
  i18n.t(navCollapsed.value ? "nav.expandSidebar" : "nav.collapseSidebar")
);

const toggleNavigation = () => {
  navCollapsed.value = !navCollapsed.value;
  localStorage.setItem("quantis.navCollapsed", String(navCollapsed.value));
};

const activeCameraCount = computed(() => {
  return camerasStore.cameras?.filter((c) => c.enabled !== false).length ?? 0;
});

const toggleLang = () => {
  const next: SupportedLocale = i18n.locale.value === "id" ? "en" : "id";
  i18n.setLocale(next);
};

const handleLogout = async () => {
  await authStore.logout();
  socketStore.disconnect();
  void router.replace({ name: "login" });
};

onMounted(() => {
  socketStore.connect();
  void loadPublicUiConfig();
  camerasStore.fetchCameras().catch(() => {});
});

onUnmounted(() => {
  socketStore.disconnect();
});
</script>

<style scoped>
/* App Shell Grid with Strict Scroll Isolation */
.shell {
  --mobile-dock-bottom-inset: calc(12px + env(safe-area-inset-bottom, 0px));
  --mobile-dock-clearance: calc(164px + env(safe-area-inset-bottom, 0px));
  --dock-motion: 300ms cubic-bezier(.22, .8, .24, 1);
  display: grid;
  grid-template-columns: 268px minmax(0, 1fr);
  height: 100vh;
  height: 100dvh;
  max-width: 100vw;
  overflow: hidden;
  background: var(--bg);
}

.brand-chevron {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  margin-inline-start: auto;
}

.tb.mobile-nav-toggle { display: none; }

.tool-icon {
  display: grid;
  place-items: center;
}

.tool-label { display: none; }

/* First-focusable Skip Link (W02) */
.skip-link {
  position: absolute;
  top: 8px;
  left: 8px;
  z-index: 9999;
  padding: 8px 16px;
  background: var(--dock);
  color: var(--on-dock);
  border: 1px solid var(--rim);
  border-radius: 8px;
  font-weight: 600;
  font-size: var(--fs-sm, 14px);
  text-decoration: none;
  transform: translateY(-160%);
  transition: transform 0.15s ease;
}

.skip-link:focus,
.skip-link:focus-visible {
  transform: translateY(0);
  outline: 2px solid var(--iris);
  outline-offset: 2px;
}

/* Floating Sidebar Rail */
.side {
  position: relative;
  height: 100vh;
  height: 100dvh;
  padding: 12px 0 12px 12px;
  z-index: 30;
  flex-shrink: 0;
}

/* Floating Dark Dock Container */
.dock {
  height: 100%;
  padding: 16px 12px 12px;
  background: var(--dock);
  color: var(--on-dock);
  border-radius: 28px;
  box-shadow: 0 20px 40px -18px rgba(10, 20, 30, 0.45), 0 0 0 1px var(--rim);
  display: flex;
  flex-direction: column;
  gap: 18px;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-width: none;
}

.dock::-webkit-scrollbar {
  display: none;
}

/* Brand Lockup */
.brand {
  position: relative;
  width: 100%;
  text-align: start;
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 44px;
  padding: 0 8px;
  text-decoration: none;
  color: inherit;
  transition: opacity .15s ease;
}

.brand:hover {
  opacity: .9;
}

.mark {
  width: 38px;
  height: 38px;
  object-fit: contain;
  flex-shrink: 0;
  border-radius: 8px;
}

.brand-info {
  display: grid;
  min-width: 0;
  line-height: 1.15;
}

.brand-info b {
  font-size: var(--fs-xl);
  font-weight: 700;
  letter-spacing: -.02em;
  color: var(--on-dock);
}

.brand-info small {
  font-size: var(--fs-xs);
  font-weight: 600;
  opacity: .62;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--on-dock);
}

/* Nav Links */
.nav {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1;
}

.nav button,
.nav a {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 44px;
  padding: 0 16px;
  border-radius: 18px;
  font-size: var(--fs-md);
  font-weight: 600;
  white-space: nowrap;
  opacity: .74;
  text-align: left;
  color: var(--on-dock);
  text-decoration: none;
  transition: opacity .15s, background-color .15s, color .15s, transform .12s;
  width: 100%;
}

.nav button:hover,
.nav a:hover {
  opacity: 1;
  background: rgba(255, 255, 255, 0.13);
}

.nav button:active,
.nav a:active {
  transform: scale(.97);
}

.nav button[aria-current="page"],
.nav a[aria-current="page"] {
  opacity: 1;
  background: var(--on-dock);
  color: var(--dock);
}

.nav button svg,
.nav a svg {
  display: block;
  width: 18px;
  height: 18px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
  flex-shrink: 0;
}

.nav i {
  margin-left: auto;
  font: 700 var(--fs-xs)/18px var(--f);
  min-width: 18px;
  height: 18px;
  text-align: center;
  border-radius: 99px;
  background: rgba(255, 255, 255, 0.18);
  color: var(--on-dock);
  font-style: normal;
  padding: 0 5px;
}

.nav button[aria-current="page"] i {
  background: rgba(17, 17, 17, 0.12);
  color: var(--dock);
}

/* Bottom Tools */
.tools {
  display: flex;
  gap: 6px;
  align-items: center;
  padding-top: 12px;
  border-top: 1px solid rgba(255, 255, 255, 0.14);
}

.tb {
  min-width: 44px;
  height: 44px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 0 12px;
  font-size: 12px;
  font-weight: 700;
  letter-spacing: .04em;
  opacity: .74;
  color: var(--on-dock);
  transition: opacity .15s, background-color .15s, transform .12s;
}

.tb:hover {
  opacity: 1;
  background: rgba(255, 255, 255, 0.13);
}

.tb:active {
  transform: scale(.96);
}

.tb svg {
  width: 18px;
  height: 18px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}

/* Tactile Spring Rotation for Theme Switch Icon */
.theme-icon-enter-active,
.theme-icon-leave-active {
  transition: transform 0.45s cubic-bezier(0.34, 1.56, 0.64, 1), opacity 0.2s ease;
}

.theme-icon-enter-from {
  transform: rotate(-90deg) scale(0.4);
  opacity: 0;
}

.theme-icon-leave-to {
  transform: rotate(90deg) scale(0.4);
  opacity: 0;
}

.tb.out {
  margin-left: auto;
  letter-spacing: 0;
  font-size: var(--fs-md);
  font-weight: 600;
}

/* Main Content Area: Independent Scroll */
.main-content {
  height: 100vh;
  height: 100dvh;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 0;
  -webkit-overflow-scrolling: touch;
}

.main-content:focus {
  outline: none;
}

.main-content:focus-visible {
  outline: 2px solid var(--iris);
  outline-offset: -2px;
}

@media (min-width: 861px) {
  .shell { transition: grid-template-columns var(--dock-motion); }
  .shell.nav-collapsed { grid-template-columns: 76px minmax(0, 1fr); }
  .dock { padding-inline: 10px; }
  .dock-content, .dock-items { display: contents; }

  .brand, .nav a, .tools .tb {
    display: grid;
    grid-template-columns: 44px minmax(0, 1fr);
    align-items: center;
    gap: 0;
    padding-inline: 0;
    text-align: start;
  }

  .brand .mark, .nav a > svg, .tools .tool-icon, .tools .out > svg {
    justify-self: center;
  }

  .nav a { grid-template-columns: 44px minmax(0, 1fr) auto; }
  .nav i { margin-inline: 0 8px; }
  .nav a[aria-current="page"] i { background: rgba(17, 17, 17, 0.12); color: var(--dock); }

  .brand-info, .nav span, .tool-label {
    display: block;
    padding-inline-start: 8px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .brand-info { padding-inline-end: 22px; }
  .brand-info small { display: block; }
  .brand-chevron { position: absolute; inset-inline-end: 6px; }

  .brand-info, .brand-chevron, .nav span, .nav i, .tool-label {
    transition: opacity 160ms ease 65ms, translate 200ms var(--ease) 65ms;
  }

  .nav-collapsed :is(.brand-info, .brand-chevron, .nav span, .nav i, .tool-label) {
    opacity: 0;
    translate: -4px 0;
    transition-delay: 0ms;
    pointer-events: none;
  }

  .tools { flex-direction: column; align-items: stretch; gap: 2px; }
  .tools .out { margin: 0; }
}

/* Mobile Bottom Pill Navigation */
@media (max-width: 860px) {
  .shell {
    grid-template-columns: 1fr;
  }
  .side {
    position: fixed;
    inset: auto 0 var(--mobile-dock-bottom-inset) 0;
    height: auto;
    padding: 0;
    display: flex;
    justify-content: center;
    pointer-events: none;
    z-index: 50;
  }
  .dock {
    height: auto;
    display: grid;
    justify-items: center;
    gap: 0;
    padding: 0;
    background: transparent;
    box-shadow: none;
    max-width: calc(100vw - 16px);
    overflow: visible;
  }
  .tb.mobile-nav-toggle {
    display: inline-flex;
    grid-row: 2;
    pointer-events: auto;
    opacity: 1;
    background: var(--dock);
    box-shadow: 0 0 0 1px var(--rim);
  }
  .dock-content {
    grid-row: 1;
    display: grid;
    grid-template-rows: 1fr;
    min-width: 0;
    transition: grid-template-rows var(--dock-motion), opacity 180ms ease, visibility 0ms;
  }
  .dock-items {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 4px;
    min-height: 0;
    overflow: hidden;
  }
  .dock-items > :is(.nav, .tools) {
    pointer-events: auto;
    border-radius: 28px;
    padding: 4px;
    margin-bottom: 8px;
    background: var(--dock);
  }
  .nav-collapsed .dock-content {
    grid-template-rows: 0fr;
    opacity: 0;
    visibility: hidden;
    transition: grid-template-rows var(--dock-motion), opacity 140ms ease, visibility 0ms 300ms;
  }
  .nav-collapsed .dock-items > :is(.nav, .tools) { pointer-events: none; }
  .nav-collapsed .main-content { padding-bottom: calc(72px + env(safe-area-inset-bottom, 0px)); }
  .brand, .nav i {
    display: none;
  }
  .nav span {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }
  .nav {
    flex-direction: row;
    gap: 2px;
    flex: none;
  }
  .nav button,
  .nav a {
    width: 44px;
    min-width: 44px;
    min-height: 44px;
    padding: 0;
    justify-content: center;
    border-radius: 999px;
    position: relative;
  }
  .tools {
    border-top: 0;
  }
  .tb {
    min-width: 44px;
    min-height: 44px;
    padding: 0 10px;
  }
  .tb.out {
    margin: 0;
  }
  .main-content {
    padding-bottom: var(--mobile-dock-clearance);
  }
}
@media (prefers-reduced-motion: reduce) {
  .shell, .dock-content, .nav-collapsed .dock-content,
  .brand-info, .brand-chevron, .nav span, .nav i, .tool-label {
    transition: none;
  }
}
</style>
