import i18n from "../i18n";

function resolveLocaleTag(locale) {
  const raw = locale || i18n.resolvedLanguage || i18n.language || "es";
  return String(raw).toLowerCase().startsWith("en") ? "en" : "es";
}

function getTranslator(locale) {
  return i18n.getFixedT(resolveLocaleTag(locale));
}

export function getDateLocale(locale) {
  return resolveLocaleTag(locale) === "en" ? "en-US" : "es";
}

function parseDateValue(value) {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value : null;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();

    // Si el string es un número largo (timestamp Unix en ms, 10+ dígitos),
    // parsearlo como número para evitar falsos positivos con formatos
    // tipo YYYYMMDD (8 dígitos).
    const numericMatch = trimmed.match(/^(\d{10,})$/);
    if (numericMatch) {
      const asNumber = Number(numericMatch[1]);
      // Guarda adicional: timestamps < 01-01-2000 son inválidos para nuestro uso
      if (Number.isFinite(asNumber) && asNumber > 946684800000) {
        const parsed = new Date(asNumber);
        if (Number.isFinite(parsed.getTime())) return parsed;
      }
    }

    const dateOnlyMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (dateOnlyMatch) {
      return new Date(Number(dateOnlyMatch[1]), Number(dateOnlyMatch[2]) - 1, Number(dateOnlyMatch[3]));
    }

    const parsed = new Date(trimmed);
    return Number.isFinite(parsed.getTime()) ? parsed : null;
  }

  if (typeof value === "number") {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed : null;
  }

  return null;
}

function shouldUseUtcCalendarDate(date) {
  const isUtcMidnight =
    date.getUTCHours() === 0 &&
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0;

  if (!isUtcMidnight) return false;

  return (
    date.getUTCFullYear() !== date.getFullYear() ||
    date.getUTCMonth() !== date.getMonth() ||
    date.getUTCDate() !== date.getDate()
  );
}

function toCalendarDate(value) {
  const parsed = parseDateValue(value);
  if (!parsed) return null;

  if (shouldUseUtcCalendarDate(parsed)) {
    return new Date(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate());
  }

  return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
}

/**
 * Obtiene la clave de día local (YYYY-MM-DD) para un valor de fecha.
 * Útil para agrupar episodios por día en estadísticas e historial.
 * Acepta null/undefined: en ese caso usa la fecha actual como fallback.
 *
 * @param {Date|string|number|null|undefined} value - Fecha a convertir.
 * @returns {string} Clave en formato "YYYY-MM-DD".
 */
export const getLocalDayKey = (value) => {
  const date = toCalendarDate(value) || toCalendarDate(new Date());
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

/**
 * Diferencia en días calendario entre una fecha y una referencia (hoy por
 * defecto). Ambas se normalizan con toCalendarDate (medianoche local), por
 * lo que el diff es múltiplo exacto de un día salvo cambios de horario
 * (DST), donde Math.round absorbe la hora de diferencia (23h/25h) y evita
 * que un "ayer" real se lea como "HOY". Valores inválidos caen a la fecha
 * de referencia.
 *
 * @param {Date|string|number|null|undefined} value - Fecha a medir.
 * @param {Date|string|number|null|undefined} [referenceValue=new Date()] - Referencia.
 * @returns {number} Días transcurridos (negativo si value es futuro).
 */
function getCalendarDayDiff(value, referenceValue = new Date()) {
  const today = toCalendarDate(referenceValue) || toCalendarDate(new Date());
  const targetDate = toCalendarDate(value) || today;
  return Math.round((today - targetDate) / (1000 * 60 * 60 * 24));
}

/**
 * Formatea una fecha como texto relativo localizado ("HOY"/"TODAY", "AYER"/"YESTERDAY",
 * "HACE N DIAS"/"N DAYS AGO", o fecha localizada en mayúsculas).
 * Acepta null/undefined: en ese caso se usa la fecha actual como fallback.
 *
 * @param {Date|string|number|null|undefined} date - Fecha a formatear.
 * @returns {string} Texto relativo localizado.
 */
export const formatRelativeDate = (date, { compact = false, locale } = {}) => {
  const t = getTranslator(locale);
  const days = getCalendarDayDiff(date);

  if (days === 0) return t("dates.todayUpper");
  if (days === 1) return t("dates.yesterdayUpper");
  if (days < 7 && days > 1) return t("dates.daysAgoUpper", { count: days });

  const today = toCalendarDate(new Date());
  const targetDate = toCalendarDate(date) || today;
  const isDifferentYear = today.getFullYear() !== targetDate.getFullYear();
  const options = { day: "numeric", month: compact ? "short" : "long" };
  if (isDifferentYear) options.year = "numeric";

  const formatted = targetDate.toLocaleDateString(getDateLocale(locale), options).toUpperCase();
  return compact ? formatted.replace(/\./g, "") : formatted;
};

/**
 * Indica si la fecha cae dentro del rango de etiqueta relativa
 * ("HOY", "AYER" o "HACE N DIAS") que produce formatRelativeDate.
 * Las fechas de 7 días o más se formatean como fecha absoluta
 * ("24 DE JULIO"), por lo que los consumidores deben evitar
 * duplicar la fecha con un formateo adicional en ese caso.
 *
 * @param {Date|string|number|null|undefined} date - Fecha a evaluar.
 * @returns {boolean} true si la fecha tiene etiqueta relativa.
 */
export const isRelativeDate = (date) => {
  const days = getCalendarDayDiff(date);
  return days >= 0 && days < 7;
};

/**
 * Genera un texto legible que describe el rango de fechas de finalización,
 * ej. "Terminado ayer" / "Completed yesterday".
 *
 * @param {Date|string|number|null} startedAt - Fecha de inicio (opcional).
 * @param {Date|string|number} completedAt - Fecha de finalización.
 * @param {Date} [referenceDate=new Date()] - Fecha de referencia para cálculos relativos.
 * @returns {string} Texto descriptivo del rango de fechas.
 */
export const formatCompletionRangeText = (startedAt, completedAt, referenceDate = new Date(), { locale } = {}) => {
  const t = getTranslator(locale);
  const dateLocale = getDateLocale(locale);
  const endDate = parseDateValue(completedAt);
  if (!endDate) return t("dates.finishedUpper");

  const refDate = toCalendarDate(referenceDate) || toCalendarDate(new Date());
  const calEndDate = toCalendarDate(endDate);

  const daysDiff = getCalendarDayDiff(calEndDate, refDate);

  let endText = "";
  if (daysDiff === 0) {
    endText = t("dates.todayLower");
  } else if (daysDiff === 1) {
    endText = t("dates.yesterdayLower");
  } else {
    const options = { day: "numeric", month: "short" };
    if (refDate.getFullYear() !== calEndDate.getFullYear()) options.year = "numeric";
    endText = t("dates.onDate", { date: calEndDate.toLocaleDateString(dateLocale, options) });
  }

  const startDate = parseDateValue(startedAt);
  if (!startDate) {
    return t("dates.completedOn", { date: endText });
  }

  const calStartDate = toCalendarDate(startDate);
  const startOptions = { day: "numeric", month: "short" };
  if (calStartDate.getFullYear() !== calEndDate.getFullYear()) startOptions.year = "numeric";
  const startText = calStartDate.toLocaleDateString(dateLocale, startOptions);

  return t("dates.startedAndCompleted", { start: startText, end: endText });
};

/**
 * Formatea una fecha de última actualización con texto relativo natural.
 *
 * @param {Date|string|number|null|undefined} value - Fecha a formatear.
 * @param {Date} [referenceDate=new Date()] - Fecha de referencia para cálculos relativos.
 * @returns {string} Texto formateado de actualización.
 */
export function formatLastUpdated(value, referenceDate = new Date(), options = {}) {
  const t = getTranslator(options.locale);
  if (!value) return t("dates.noData");
  const date = parseDateValue(value);
  if (!date) return typeof value === "string" ? value : t("dates.noData");

  const now = referenceDate instanceof Date ? referenceDate : new Date();
  const diffMs = now.getTime() - date.getTime();
  const timeStr = formatTime24h(date);

  if (!options.alwaysIncludeTime) {
    if (diffMs < 60000) return t("dates.justNow");

    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 60) return t("dates.minutesAgoShort", { count: diffMin });
  }

  const calDate = toCalendarDate(date);
  const calToday = toCalendarDate(now);
  const dayDiff = Math.round((calToday - calDate) / (1000 * 60 * 60 * 24));

  if (dayDiff === 0) return t("dates.todayAt", { time: timeStr });
  if (dayDiff === 1) return t("dates.yesterdayAt", { time: timeStr });
  if (dayDiff < 7) return t("dates.daysAgoShortAt", { count: dayDiff, time: timeStr });

  const months = t("dates.monthsShort", { returnObjects: true });
  const day = date.getDate();
  const month = months[date.getMonth()];
  const isDiffYear = date.getFullYear() !== now.getFullYear();

  return isDiffYear
    ? `${day} ${month} ${date.getFullYear()}, ${timeStr}`
    : `${day} ${month}, ${timeStr}`;
}

/** Formatea la fecha real de un evento de actividad en hora local. */
export function formatActivityTimestamp(value, referenceDate = new Date(), { locale } = {}) {
  const t = getTranslator(locale);
  const date = parseDateValue(value);
  const now = parseDateValue(referenceDate);
  if (!date || !now) return t("dates.dateUnavailable");

  const time = formatTime24h(date);
  const months = t("dates.monthsShort", { returnObjects: true });
  const absolute = () => t("dates.atTime", {
    date: `${date.getDate()} ${months[date.getMonth()]}${date.getFullYear() !== now.getFullYear() ? ` ${date.getFullYear()}` : ""}`,
    time,
  });
  const elapsed = now.getTime() - date.getTime();
  if (elapsed < 0) return absolute();

  const dayNumber = (d) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000;
  const days = dayNumber(now) - dayNumber(date);
  if (days === 0) {
    if (elapsed < 60000) return t("dates.justNow");
    const minutes = Math.floor(elapsed / 60000);
    if (minutes < 60) return t("dates.minutesAgo", { count: minutes });
    const hours = Math.floor(minutes / 60);
    return t("dates.hoursAgo", { count: hours });
  }
  if (days === 1) return t("dates.yesterdayAtFull", { time });
  if (days < 7) return t("dates.daysAgoAt", { count: days, time });
  return absolute();
}

/** Formatea la fecha real de un próximo estreno en hora local. */
export function formatUpcomingTimestamp(value, referenceDate = new Date(), { locale } = {}) {
  const t = getTranslator(locale);
  const date = parseDateValue(value);
  const now = parseDateValue(referenceDate);
  if (!date || !now) return t("dates.dateUnavailable");

  const time = formatTime24h(date);
  const remaining = date.getTime() - now.getTime();
  if (remaining <= 0) return t("dates.today");

  const dayNumber = (d) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000;
  const days = dayNumber(date) - dayNumber(now);
  if (days === 0) {
    if (remaining < 60000) return t("dates.inAMoment");
    const minutes = Math.floor(remaining / 60000);
    if (minutes < 60) return t("dates.inMinutes", { count: minutes });
    const hours = Math.floor(minutes / 60);
    return t("dates.inHours", { count: hours });
  }
  if (days === 1) return t("dates.tomorrowAt", { time });
  if (days < 7) return t("dates.inDaysAt", { count: days, time });

  const months = t("dates.monthsShort", { returnObjects: true });
  return t("dates.atTime", {
    date: `${date.getDate()} ${months[date.getMonth()]}${date.getFullYear() !== now.getFullYear() ? ` ${date.getFullYear()}` : ""}`,
    time,
  });
}

/**
 * Formatea una fecha como hora 24h estándar (ej: "14:30h", "00:38h").
 *
 * @param {Date} date - Objeto Date válido.
 * @returns {string} Hora en formato "HH:mmh".
 */
export function formatTime24h(date) {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return "";
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}h`;
}

/**
 * Formatea una fecha con detalle completo y exacto para tooltips de accesibilidad.
 *
 * @param {Date|string|number|null|undefined} value - Fecha a formatear.
 * @returns {string} Fecha y hora completa.
 */
export function formatExactDateTime(value, { locale } = {}) {
  if (!value) return "";
  const date = parseDateValue(value);
  if (!date) return "";

  const t = getTranslator(locale);
  const day = date.getDate();
  const months = t("dates.monthsLong", { returnObjects: true });
  const month = months[date.getMonth()];
  const year = date.getFullYear();
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");

  return t("dates.exactDateTime", {
    day,
    month,
    year,
    time: `${hours}:${minutes}:${seconds}h`,
  });
}
