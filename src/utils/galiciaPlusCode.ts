import { AdditionalPhone, Coordinates, OrderPriority, ServiceType } from "@/types/pelletGalicia";

const OLC_ALPHABET = "23456789CFGHJMPQRVWX";
const OLC_BASE = 20;
const PAIR_RESOLUTIONS = [20.0, 1.0, 0.05, 0.0025, 0.000125];
const GRID_COLS = 4;
const GRID_ROWS = 5;

function normalizeText(str?: string): string {
  if (!str) return "";
  return str
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ");
}

/**
 * Coordenadas aproximadas de referencia para concellos y provincias de Galicia.
 * Se usan para resolver Plus Codes cortos (ej. 652W+HVL) y ubicar clientes sin GPS inicial.
 */
const GALICIA_LOCATIONS: Array<{ keys: string[]; lat: number; lng: number }> = [
  { keys: ["xinzo", "limia"], lat: 42.0636, lng: -7.7244 },
  { keys: ["escornabois"], lat: 42.0497, lng: -7.6691 },
  { keys: ["trasmiras"], lat: 42.0235, lng: -7.6152 },
  { keys: ["baltar"], lat: 41.9498, lng: -7.7163 },
  { keys: ["porqueira"], lat: 42.0185, lng: -7.8482 },
  { keys: ["vilar de santos"], lat: 42.0853, lng: -7.7955 },
  { keys: ["sandias"], lat: 42.1112, lng: -7.7568 },
  { keys: ["sarreaus"], lat: 42.0865, lng: -7.6033 },
  { keys: ["calvos de randin"], lat: 41.9462, lng: -7.8965 },
  { keys: ["cualedro"], lat: 41.9885, lng: -7.5968 },
  { keys: ["monterrei", "verin"], lat: 41.9416, lng: -7.4368 },
  { keys: ["allariz"], lat: 42.1895, lng: -7.8016 },
  { keys: ["maceda"], lat: 42.2708, lng: -7.6512 },
  { keys: ["banos de molgas", "molgas"], lat: 42.2414, lng: -7.6736 },
  { keys: ["esgos"], lat: 42.3256, lng: -7.6975 },
  { keys: ["xunqueira de ambia"], lat: 42.2039, lng: -7.7347 },
  { keys: ["xunqueira de espadanedo"], lat: 42.3188, lng: -7.6287 },
  { keys: ["parada de sil"], lat: 42.3827, lng: -7.5689 },
  { keys: ["montederramo"], lat: 42.2747, lng: -7.5021 },
  { keys: ["castro caldelas"], lat: 42.3752, lng: -7.4158 },
  { keys: ["vilar de barrio"], lat: 42.1604, lng: -7.6119 },
  { keys: ["celanova"], lat: 42.1518, lng: -7.9571 },
  { keys: ["o pereiro de aguiar", "pereiro"], lat: 42.3463, lng: -7.8006 },
  { keys: ["san cibrao", "ourense"], lat: 42.3358, lng: -7.8639 },
  { keys: ["arcade", "soutomaior"], lat: 42.3422, lng: -8.6042 },
  { keys: ["pontesampaio", "pontevedra"], lat: 42.3831, lng: -8.6443 },
  { keys: ["vigo"], lat: 42.2406, lng: -8.7207 },
  { keys: ["muros", "esteiro"], lat: 42.7751, lng: -9.0574 },
  { keys: ["boiro"], lat: 42.6467, lng: -8.8825 },
  { keys: ["noia"], lat: 42.7852, lng: -8.8878 },
  { keys: ["ribeira"], lat: 42.5561, lng: -8.9936 },
  { keys: ["mazaricos"], lat: 42.9367, lng: -8.9922 },
  { keys: ["santiago"], lat: 42.8782, lng: -8.5448 },
  { keys: ["a coruna", "coruna"], lat: 43.3623, lng: -8.4115 },
  { keys: ["lugo"], lat: 43.0097, lng: -7.5567 },
];

export function resolveGaliciaReferenceCoords(
  concello?: string,
  province?: string,
  address?: string
): Coordinates {
  const combined = normalizeText(`${concello || ""} ${address || ""} ${province || ""}`);
  for (const item of GALICIA_LOCATIONS) {
    if (item.keys.some((k) => combined.includes(k))) {
      return { lat: item.lat, lng: item.lng };
    }
  }
  // Por defecto: Xinzo de Limia / Base Central
  return { lat: 42.0636, lng: -7.7244 };
}

function encodePrefixPairs(lat: number, lng: number, pairCount: number): string {
  let remLat = Math.max(0, Math.min(180 - 1e-9, lat + 90));
  let remLng = Math.max(0, Math.min(360 - 1e-9, lng + 180));
  let out = "";

  for (let i = 0; i < pairCount; i++) {
    const res = PAIR_RESOLUTIONS[i];
    const latDigit = Math.floor(remLat / res);
    remLat -= latDigit * res;
    const lngDigit = Math.floor(remLng / res);
    remLng -= lngDigit * res;
    out += OLC_ALPHABET[latDigit] + OLC_ALPHABET[lngDigit];
  }
  return out;
}

function decodeFullPlusCode(fullCode: string): Coordinates | null {
  const clean = fullCode.toUpperCase().replace(/\+/g, "").replace(/0/g, "");
  if (clean.length < 8) return null;

  let latLo = -90.0;
  let lngLo = -180.0;
  let latStep = 20.0;
  let lngStep = 20.0;

  const pairChars = Math.min(10, clean.length);
  for (let i = 0; i < pairChars; i += 2) {
    const latVal = OLC_ALPHABET.indexOf(clean[i]);
    const lngVal = OLC_ALPHABET.indexOf(clean[i + 1]);
    if (latVal === -1 || lngVal === -1) return null;

    latStep = PAIR_RESOLUTIONS[i / 2];
    lngStep = latStep;
    latLo += latVal * latStep;
    lngLo += lngVal * lngStep;
  }

  for (let i = 10; i < clean.length; i++) {
    const val = OLC_ALPHABET.indexOf(clean[i]);
    if (val === -1) return null;
    const row = Math.floor(val / GRID_COLS);
    const col = val % GRID_COLS;
    latStep /= GRID_ROWS;
    lngStep /= GRID_COLS;
    latLo += row * latStep;
    lngLo += col * lngStep;
  }

  return {
    lat: Number((latLo + latStep / 2).toFixed(6)),
    lng: Number((lngLo + lngStep / 2).toFixed(6)),
  };
}

/**
 * Decodifica un Plus Code completo (8CJM652W+HVL) o corto (652W+HVL, 88XX+M5C)
 * usando coordenadas de referencia del concello/provincia.
 */
export function decodePlusCode(
  rawText: string,
  refCoords: Coordinates
): Coordinates | null {
  if (!rawText) return null;

  const match = rawText
    .toUpperCase()
    .match(/([23456789CFGHJMPQRVWX0]{2,8}\+[23456789CFGHJMPQRVWX]{2,4})/);
  if (!match) return null;

  const token = match[1];
  const plusIdx = token.indexOf("+");
  if (plusIdx === -1) return null;

  // Código completo
  if (plusIdx === 8) {
    return decodeFullPlusCode(token);
  }

  // Código corto (2, 4 o 6 dígitos antes de +)
  if (plusIdx !== 2 && plusIdx !== 4 && plusIdx !== 6) {
    return null;
  }

  const paddingLength = 8 - plusIdx;
  const pairCount = paddingLength / 2;
  const prefix = encodePrefixPairs(refCoords.lat, refCoords.lng, pairCount);
  const fullCandidate = prefix + token;
  const decoded = decodeFullPlusCode(fullCandidate);
  if (!decoded) return null;

  const resolution = Math.pow(OLC_BASE, 2 - pairCount);
  const halfRes = resolution / 2.0;

  let lat = decoded.lat;
  let lng = decoded.lng;

  if (refCoords.lat + halfRes < lat) {
    lat -= resolution;
  } else if (refCoords.lat - halfRes > lat) {
    lat += resolution;
  }

  if (refCoords.lng + halfRes < lng) {
    lng -= resolution;
  } else if (refCoords.lng - halfRes > lng) {
    lng += resolution;
  }

  return {
    lat: Number(lat.toFixed(6)),
    lng: Number(lng.toFixed(6)),
  };
}

/**
 * Extrae uno o varios teléfonos españoles de una celda Excel junto con la etiqueta/contacto asociada.
 * Ej: "678902020 JAVI" -> [{ number: "678902020", label: "JAVI" }]
 */
export function extractPhonesFromCell(
  rawCell: string,
  externalLabel?: string
): AdditionalPhone[] {
  if (!rawCell) return [];
  const text = String(rawCell).trim();
  if (!text) return [];

  const results: AdditionalPhone[] = [];
  const regex = /(?:(?:\+|00)34[\s.-]*)?([6789](?:[\s.-]*\d){8})/g;
  const matches: Array<{ num: string; start: number; end: number }> = [];

  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    const cleanNum = m[1].replace(/\D/g, "");
    if (cleanNum.length === 9) {
      matches.push({ num: cleanNum, start: m.index, end: regex.lastIndex });
    }
  }

  if (matches.length === 0) return [];

  matches.forEach((item, idx) => {
    const nextStart =
      idx + 1 < matches.length ? matches[idx + 1].start : text.length;
    const trailingRaw = text
      .slice(item.end, nextStart)
      .replace(/^[\s\-:/,;()]+|[\s\-:/,;()]+$/g, "")
      .trim();

    let label = trailingRaw.slice(0, 50);
    if (!label && idx === 0 && externalLabel) {
      label = externalLabel.trim().slice(0, 50);
    }

    if (!results.some((r) => r.number === item.num)) {
      results.push({
        number: item.num,
        ...(label ? { label } : {}),
      });
    }
  });

  return results;
}

export interface AutoOrderDetection {
  shouldCreate: boolean;
  serviceType: ServiceType;
  priority: OrderPriority;
  needsParts: boolean;
  partsNote?: string;
  technicalNotes: string;
}

/**
 * Analiza columnas de estado/observación/motivo del Excel (en gallego o castellano)
 * para decidir si se debe crear un parte activo al importar.
 */
export function classifyExcelRowAction(
  statusText: string,
  techOrNoteText: string,
  reasonText: string,
  sheetName?: string
): AutoOrderDetection | null {
  const combinedRaw = [statusText, reasonText, techOrNoteText]
    .map((s) => (s || "").trim())
    .filter(Boolean)
    .join(" · ");

  const normStatus = normalizeText(statusText);
  const normCombined = normalizeText(combinedRaw);
  const normSheet = normalizeText(sheetName);

  // Negaciones / aplazamientos explícitos en gallego o castellano
  const isDeclinedOrWaiting =
    normCombined.includes("non lle fai falta") ||
    normCombined.includes("non fai falta") ||
    normCombined.includes("no le hace falta") ||
    normCombined.includes("no hace falta") ||
    normCombined.includes("non quere") ||
    normCombined.includes("no quiere") ||
    normCombined.includes("non este ano") ||
    normCombined.includes("xa avisa") ||
    normCombined.includes("ya avisa") ||
    normCombined.includes("esperar resposta") ||
    normCombined.includes("esperar respuesta") ||
    normCombined.includes("entra o buzon");

  if (isDeclinedOrWaiting) {
    return null;
  }

  // Hoja o texto de piezas pendientes
  if (
    normSheet.includes("pieza") ||
    normSheet.includes("peza") ||
    normCombined.includes("falta pieza") ||
    normCombined.includes("falta peza") ||
    normCombined.includes("pieza pendiente") ||
    normCombined.includes("peza pendente")
  ) {
    return {
      shouldCreate: true,
      serviceType: "Avería",
      priority: "Normal",
      needsParts: true,
      partsNote: combinedRaw.slice(0, 240) || "Pendiente de pieza (Excel)",
      technicalNotes: combinedRaw.slice(0, 400),
    };
  }

  // Avería / incidencia
  const isBreakdown =
    normSheet.includes("incidencia") ||
    normCombined.includes("averia") ||
    normCombined.includes("incidencia") ||
    normCombined.includes("non acende") ||
    normCombined.includes("no enciende") ||
    normCombined.includes("non funciona") ||
    normCombined.includes("no funciona") ||
    normCombined.includes("error") ||
    normCombined.includes("fallo") ||
    normCombined.includes("fuga") ||
    normCombined.includes("alarma");

  if (isBreakdown) {
    return {
      shouldCreate: true,
      serviceType: "Avería",
      priority: "Urgente",
      needsParts: false,
      technicalNotes: combinedRaw.slice(0, 400),
    };
  }

  // Mantenimiento / Limpieza / Revisión (solo si no está ya marcado OK/Hecho)
  const isCompletedOk =
    normStatus === "ok" ||
    normStatus === "feito" ||
    normStatus === "hecho" ||
    normStatus === "no" ||
    normStatus === "non";

  const wantsMaintenance =
    normSheet.includes("facer limpeza") ||
    normSheet.includes("hacer limpieza") ||
    normCombined.includes("ir facer limpeza") ||
    normCombined.includes("ir facer limpez") ||
    normCombined.includes("ir hacer limpieza") ||
    normCombined.includes("ir facer mantemento") ||
    normCombined.includes("facer mantemento") ||
    normCombined.includes("hacer mantenimiento") ||
    normStatus === "si";

  if (wantsMaintenance && !isCompletedOk) {
    return {
      shouldCreate: true,
      serviceType: "Revisión",
      priority: "Normal",
      needsParts: false,
      technicalNotes: combinedRaw.slice(0, 400) || "Limpieza / Mantenimiento",
    };
  }

  return null;
}
