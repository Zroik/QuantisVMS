import { defineStore } from "pinia";
import { ref } from "vue";

export type ThemeMode = "light" | "dark";
export type ThemeSetting = "system" | "light" | "dark";

export const useThemeStore = defineStore("theme", () => {
  const readStoredSetting = (): ThemeSetting => {
    try {
      if (typeof localStorage !== "undefined") {
        const mode = localStorage.getItem("vms_theme_mode") as ThemeSetting | null;
        if (mode === "system" || mode === "light" || mode === "dark") return mode;
        const legacy = localStorage.getItem("vms_theme") as ThemeMode | null;
        if (legacy === "light" || legacy === "dark") return legacy;
      }
    } catch {}
    return "system";
  };

  const resolveEffective = (set: ThemeSetting): ThemeMode => {
    if (set === "light" || set === "dark") return set;
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    }
    return "light";
  };

  const initialSetting = readStoredSetting();
  const setting = ref<ThemeSetting>(initialSetting);
  const theme = ref<ThemeMode>(resolveEffective(initialSetting));

  const applyTheme = (mode: ThemeSetting) => {
    const validMode: ThemeSetting =
      mode === "system" || mode === "light" || mode === "dark" ? mode : "system";
    setting.value = validMode;
    const effective = resolveEffective(validMode);
    theme.value = effective;

    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem("vms_theme_mode", validMode);
        localStorage.setItem("vms_theme", effective);
      }
    } catch {}

    if (typeof document !== "undefined" && document.documentElement) {
      const root = document.documentElement;
      root.dataset.theme = effective;
      root.dataset.themeSetting = validMode;
      root.style.colorScheme = effective;
      if (effective === "dark") {
        root.classList.add("dark");
      } else {
        root.classList.remove("dark");
      }
    }
  };

  // Synchronize OS dark/light media query changes when in system mode
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    const mql = window.matchMedia("(prefers-color-scheme: dark)");
    const handleMediaChange = (e: MediaQueryListEvent | MediaQueryList) => {
      if (setting.value === "system") {
        const nextEffective: ThemeMode = e.matches ? "dark" : "light";
        theme.value = nextEffective;
        if (typeof document !== "undefined" && document.documentElement) {
          const root = document.documentElement;
          root.dataset.theme = nextEffective;
          root.style.colorScheme = nextEffective;
          if (nextEffective === "dark") {
            root.classList.add("dark");
          } else {
            root.classList.remove("dark");
          }
        }
      }
    };
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", handleMediaChange);
    } else if (typeof (mql as any).addListener === "function") {
      (mql as any).addListener(handleMediaChange);
    }
  }

  // Synchronize cross-tab theme changes
  if (typeof window !== "undefined") {
    window.addEventListener("storage", (e: StorageEvent) => {
      if (e.key === "vms_theme_mode" || e.key === "vms_theme") {
        const val = e.newValue as ThemeSetting | null;
        if (val === "dark" || val === "light" || val === "system") {
          applyTheme(val);
        }
      }
    });
  }

  // Initial application to synchronize dataset and class
  applyTheme(initialSetting);

  const toggleTheme = (event?: MouseEvent | { clientX: number; clientY: number }) => {
    const nextTheme: ThemeMode = theme.value === "dark" ? "light" : "dark";
    const isDarkToLight = theme.value === "dark";

    const hasMatchMedia = typeof window !== "undefined" && typeof window.matchMedia === "function";
    const isReducedMotion = hasMatchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const isAppearanceTransition =
      typeof document !== "undefined" &&
      "startViewTransition" in document &&
      !isReducedMotion;

    if (!isAppearanceTransition) {
      applyTheme(nextTheme);
      return;
    }

    let btn: HTMLElement | null = null;
    if (event && "currentTarget" in event && event.currentTarget instanceof HTMLElement) {
      btn = event.currentTarget;
    } else if (event && "target" in event && event.target instanceof HTMLElement) {
      btn = event.target.closest<HTMLElement>("button#theme, #theme, button.tb, button");
    }

    if (!btn && typeof document !== "undefined") {
      btn = document.getElementById("theme") || document.querySelector<HTMLElement>("button.tb, #theme");
    }

    let x: number;
    let y: number;

    if (btn && typeof btn.getBoundingClientRect === "function") {
      const rect = (btn.querySelector("[data-theme-icon]") ?? btn).getBoundingClientRect();
      x = rect.left + rect.width / 2;
      y = rect.top + rect.height / 2;
    } else if (
      event &&
      typeof (event as any).clientX === "number" &&
      typeof (event as any).clientY === "number" &&
      ((event as any).clientX !== 0 || (event as any).clientY !== 0)
    ) {
      x = (event as any).clientX;
      y = (event as any).clientY;
    } else {
      x = typeof window !== "undefined" ? window.innerWidth / 2 : 0;
      y = typeof window !== "undefined" ? window.innerHeight / 2 : 0;
    }

    const endRadius = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y)
    );

    const duration = Math.min(780, Math.max(550, Math.round(endRadius * 0.44)));

    const transitionDirection = isDarkToLight ? "dark-to-light" : "light-to-dark";
    document.documentElement.dataset.themeTransition = transitionDirection;

    const transition = (document as any).startViewTransition(() => {
      applyTheme(nextTheme);
    });

    transition.ready.then(() => {
      if (isDarkToLight) {
        const anim = document.documentElement.animate(
          {
            clipPath: [
              `circle(${endRadius}px at ${x}px ${y}px)`,
              `circle(0px at ${x}px ${y}px)`,
            ],
          },
          {
            duration,
            easing: "cubic-bezier(0.25, 1, 0.4, 1)",
            pseudoElement: "::view-transition-old(root)",
          }
        );
        anim.onfinish = () => {
          delete document.documentElement.dataset.themeTransition;
        };
      } else {
        const anim = document.documentElement.animate(
          {
            clipPath: [
              `circle(0px at ${x}px ${y}px)`,
              `circle(${endRadius}px at ${x}px ${y}px)`,
            ],
          },
          {
            duration,
            easing: "cubic-bezier(0.25, 1, 0.4, 1)",
            pseudoElement: "::view-transition-new(root)",
          }
        );
        anim.onfinish = () => {
          delete document.documentElement.dataset.themeTransition;
        };
      }
    });

    transition.finished.finally(() => {
      delete document.documentElement.dataset.themeTransition;
    });
  };

  return {
    setting,
    theme,
    toggleTheme,
    applyTheme,
  };
});
