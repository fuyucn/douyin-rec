/**
 * i18n.tsx — react-i18next 配置(简体中文 / English)。
 *
 * 词典 DICT 直接作 i18next resources(嵌套 key,如 "nav.title")。**单花括号插值** {var}
 * (见底部 init 的 interpolation 配置);计数走 i18next 复数(count + _one/_other,如 tasks.lines)。
 * 语言持久化 localStorage(drec.lang),默认跟浏览器语言。
 *
 * 用法:const t = useT(); t("nav.title"); t("tasks.lines",{count:n});  const [lang,setLang]=useLang();
 */
import i18next from "i18next";
import { initReactI18next, useTranslation } from "react-i18next";
import { useCallback } from "react";
import { DICT } from "./i18n-dict.js";

export type Lang = "zh" | "en";
const STORAGE = "drec.lang";

function detectInitial(): Lang {
  try {
    const saved = localStorage.getItem(STORAGE);
    if (saved === "zh" || saved === "en") return saved;
    return /^zh/i.test(navigator.language) ? "zh" : "en"; // zh* → zh,其余 → en
  } catch {
    return "zh";
  }
}

/** 读/切当前语言(写 localStorage + i18next.changeLanguage)。 */
export function useLang(): [Lang, (l: Lang) => void] {
  const { i18n } = useTranslation();
  const lang = (i18n.language === "en" ? "en" : "zh") as Lang;
  const setLang = useCallback(
    (l: Lang) => {
      try {
        localStorage.setItem(STORAGE, l);
      } catch {
        /* ignore */
      }
      void i18n.changeLanguage(l);
    },
    [i18n],
  );
  return [lang, setLang];
}

/** t(key, vars):react-i18next 的 t(vars 作 options;含 count 触发复数)。 */
export function useT(): (key: string, vars?: Record<string, string | number>) => string {
  const { t } = useTranslation();
  return useCallback((key: string, vars?: Record<string, string | number>) => t(key, vars ?? {}) as string, [t]);
}

// ── 词典(= i18next resources)──────────────────────────────────────────────────
// 数据在 ./i18n-dict.ts(纯数据、不 import React):check-i18n 与 test/web 直接 import 它,
// 不再对源码文本求值。

// 模块加载即初始化(main.tsx import 本文件触发)。单花括号插值 {var};escapeValue=false(React 已转义)。
void i18next.use(initReactI18next).init({
  resources: { zh: { translation: DICT.zh }, en: { translation: DICT.en } },
  lng: detectInitial(),
  fallbackLng: "zh",
  interpolation: { prefix: "{", suffix: "}", escapeValue: false },
});

export default i18next;
