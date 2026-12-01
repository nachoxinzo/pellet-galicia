"use client";

import React, { useMemo, useState } from "react";
import readXlsxFile from "read-excel-file/browser";
import {
  FileSpreadsheet,
  Upload,
  X,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  MapPin,
  Phone,
  Wrench,
  Sparkles,
} from "lucide-react";
import {
  AdditionalPhone,
  Coordinates,
  OrderPriority,
  ServiceType,
} from "@/types/pelletGalicia";
import {
  AutoOrderDetection,
  classifyExcelRowAction,
  decodePlusCode,
  extractPhonesFromCell,
  resolveGaliciaReferenceCoords,
} from "@/utils/galiciaPlusCode";
import { cloudApi, CloudApiError } from "@/services/cloudApi";

interface ExcelImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  onImported: () => Promise<void> | void;
  warehouseCoordinates: Coordinates;
}

type ColumnRole =
  | "cliente"
  | "maquina"
  | "serie"
  | "fecha"
  | "tlf1"
  | "tlf2"
  | "tlf3"
  | "ubicacion"
  | "direccion"
  | "concello"
  | "provincia"
  | "estado"
  | "tecnico"
  | "motivo";

type ColumnMapping = Record<ColumnRole, number | null>;

interface PreparedExcelRow {
  rowIndex: number;
  name: string;
  village: string;
  concello?: string;
  phone: string;
  additionalPhones: AdditionalPhone[];
  coordinates: Coordinates;
  gpsVerified: boolean;
  gpsSource: "pluscode" | "coords" | "concello";
  plusCodeRaw?: string;
  equipmentInfo: string;
  serialNumber: string;
  internalNotes: string;
  lastServiceDate?: string;
  autoOrder: {
    serviceType: ServiceType;
    priority: OrderPriority;
    needsParts: boolean;
    partsNote?: string;
    technicalNotes: string;
  } | null;
}

function normHeader(val: unknown): string {
  return String(val ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function formatCellValue(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, "0");
    const d = String(val.getDate()).padStart(2, "0");
    return `${d}-${m}-${y}`;
  }
  return String(val).trim();
}

function parseExcelDateIso(val: unknown): string | undefined {
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return val.toISOString();
  }
  const s = String(val ?? "").trim();
  if (!s) return undefined;
  const m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (!m) return undefined;
  let year = Number(m[3]);
  if (year < 100) year += year >= 70 ? 1900 : 2000;
  const month = Number(m[2]);
  const day = Number(m[1]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const dt = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  return Number.isNaN(dt.getTime()) ? undefined : dt.toISOString();
}

function parseDirectCoords(rawText: string): Coordinates | null {
  const m = rawText.match(
    /(-?\d{1,2}\.\d{4,})\s*[,\s;]\s*(-?\d{1,2}\.\d{4,})/
  );
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  if (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= 35 &&
    lat <= 45 &&
    lng >= -12 &&
    lng <= 5
  ) {
    return { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) };
  }
  return null;
}

function detectHeaderRowIndex(rows: unknown[][]): number {
  let bestIdx = 0;
  let bestScore = -1;
  const limit = Math.min(rows.length, 10);

  for (let i = 0; i < limit; i++) {
    const row = rows[i] || [];
    let score = 0;
    for (const cell of row) {
      const h = normHeader(cell);
      if (!h) continue;
      if (
        h.includes("cliente") ||
        h.includes("maquina") ||
        h.includes("telefono") ||
        h === "tlf 2" ||
        h.includes("ubicacion") ||
        h.includes("direccion") ||
        h.includes("concello") ||
        h.includes("provincia") ||
        h.includes("tecnico") ||
        h.includes("motivo")
      ) {
        score += 1;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestScore >= 2 ? bestIdx : 0;
}

function autoMapColumns(headers: string[]): ColumnMapping {
  const map: ColumnMapping = {
    cliente: null,
    maquina: null,
    serie: null,
    fecha: null,
    tlf1: null,
    tlf2: null,
    tlf3: null,
    ubicacion: null,
    direccion: null,
    concello: null,
    provincia: null,
    estado: null,
    tecnico: null,
    motivo: null,
  };

  headers.forEach((rawHeader, idx) => {
    const h = normHeader(rawHeader);
    if (!h) return;

    if (map.cliente === null && (h === "cliente" || h.includes("nombre") || h.includes("cliente"))) {
      map.cliente = idx;
    } else if (map.maquina === null && (h.includes("maquina") || h.includes("equipo") || h.includes("modelo") || h.includes("caldera") || h.includes("estufa"))) {
      map.maquina = idx;
    } else if (
      map.serie === null &&
      (h.includes("serie") || h === "sn" || h === "s n" || h.includes("instala") || h.includes("n serie"))
    ) {
      map.serie = idx;
    } else if (map.fecha === null && (h.includes("fecha") || h === "f ins")) {
      map.fecha = idx;
    } else if (
      map.tlf1 === null &&
      (h === "telefono" || h === "tlf" || h === "tlf 1" || h === "tel" || h === "movil")
    ) {
      map.tlf1 = idx;
    } else if (map.tlf2 === null && (h === "tlf 2" || h === "tlf2" || h === "telefono 2")) {
      map.tlf2 = idx;
    } else if (map.tlf3 === null && (h === "tlf 3" || h === "tlf3" || h === "otro tlf")) {
      map.tlf3 = idx;
    } else if (map.ubicacion === null && (h.includes("ubicacion") || h.includes("plus code") || h.includes("coordenadas") || h === "gps")) {
      map.ubicacion = idx;
    } else if (map.direccion === null && (h.includes("direccion") || h.includes("domicilio") || h.includes("rua") || h.includes("calle"))) {
      map.direccion = idx;
    } else if (map.concello === null && (h.includes("concello") || h.includes("municipio") || h.includes("localidad") || h.includes("pueblo"))) {
      map.concello = idx;
    } else if (map.provincia === null && h.includes("provincia")) {
      map.provincia = idx;
    } else if (map.estado === null && (h === "estado" || h === "ok" || h === "si" || h === "realizado" || h === "situacion")) {
      map.estado = idx;
    } else if (map.tecnico === null && (h.includes("tecnico") || h.includes("operario") || h.includes("notas"))) {
      map.tecnico = idx;
    } else if (map.motivo === null && (h.includes("motivo") || h.includes("averia") || h.includes("observaciones") || h.includes("detalle"))) {
      map.motivo = idx;
    }
  });

  // Si hay columnas sin cabecera justo entre PROVINCIA y TECNICO, suele ser la columna OK / SI / NO
  if (
    map.estado === null &&
    map.provincia !== null &&
    map.tecnico !== null &&
    map.tecnico - map.provincia === 2 &&
    !normHeader(headers[map.provincia + 1])
  ) {
    map.estado = map.provincia + 1;
  }

  return map;
}

const COLUMN_LABELS: Array<{ key: ColumnRole; label: string }> = [
  { key: "cliente", label: "Cliente *" },
  { key: "maquina", label: "Máquina / Equipo" },
  { key: "serie", label: "Nº Serie / Instala" },
  { key: "tlf1", label: "Teléfono 1" },
  { key: "tlf2", label: "Teléfono 2" },
  { key: "tlf3", label: "Teléfono 3 / Extra" },
  { key: "ubicacion", label: "Ubicación (Plus Code / GPS)" },
  { key: "direccion", label: "Dirección" },
  { key: "concello", label: "Concello" },
  { key: "provincia", label: "Provincia" },
  { key: "estado", label: "Estado (OK / SI / NO)" },
  { key: "tecnico", label: "Técnico / Aviso" },
  { key: "motivo", label: "Motivo / Observación" },
  { key: "fecha", label: "Fecha instalación" },
];

function parseCsvToMatrix(text: string): unknown[][] {
  const clean = text.replace(/^\uFEFF/, "");
  const firstLineEnd = clean.search(/\r?\n/);
  const firstLine = firstLineEnd === -1 ? clean : clean.slice(0, firstLineEnd);
  const semicolonCount = (firstLine.match(/;/g) || []).length;
  const commaCount = (firstLine.match(/,/g) || []).length;
  const delimiter = semicolonCount > commaCount ? ";" : ",";

  const rows: unknown[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field.trim());
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && clean[i + 1] === "\n") i++;
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) {
        rows.push(row);
      }
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  row.push(field.trim());
  if (row.some((cell) => cell.length > 0)) {
    rows.push(row);
  }
  return rows;
}

export default function ExcelImportModal({
  isOpen,
  onClose,
  onImported,
  warehouseCoordinates,
}: ExcelImportModalProps) {
  const [fileName, setFileName] = useState<string>("");
  const [sheetsData, setSheetsData] = useState<Record<string, unknown[][]> | null>(
    null
  );
  const [sheetNames, setSheetNames] = useState<string[]>([]);
  const [selectedSheet, setSelectedSheet] = useState<string>("");
  const [mapping, setMapping] = useState<ColumnMapping | null>(null);
  const [createOrders, setCreateOrders] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [progressText, setProgressText] = useState<string>("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [resultSummary, setResultSummary] = useState<{
    insertedCount: number;
    updatedCount: number;
    createdOrdersCount: number;
    verifiedGpsCount: number;
  } | null>(null);

  const sheetData = useMemo(() => {
    if (!sheetsData || !selectedSheet) {
      return { headers: [] as string[], dataRows: [] as unknown[][] };
    }
    const matrix = sheetsData[selectedSheet];
    if (!matrix || matrix.length === 0) {
      return { headers: [] as string[], dataRows: [] as unknown[][] };
    }

    const headerIdx = detectHeaderRowIndex(matrix);
    const rawHeaders = matrix[headerIdx] || [];
    const maxCols = Math.max(
      rawHeaders.length,
      ...matrix.slice(headerIdx + 1, headerIdx + 30).map((r) => r.length)
    );
    const headers = Array.from({ length: maxCols }, (_, idx) => {
      const text = formatCellValue(rawHeaders[idx]);
      return text || `Columna ${idx + 1}`;
    });

    const dataRows = matrix.slice(headerIdx + 1);
    return { headers, dataRows };
  }, [sheetsData, selectedSheet]);

  const effectiveMapping = useMemo(() => {
    if (mapping) return mapping;
    if (sheetData.headers.length === 0) return null;
    return autoMapColumns(sheetData.headers);
  }, [mapping, sheetData.headers]);

  const preparedRows = useMemo<PreparedExcelRow[]>(() => {
    if (!effectiveMapping || sheetData.dataRows.length === 0) return [];

    const out: PreparedExcelRow[] = [];

    sheetData.dataRows.forEach((rawRow, idx) => {
      const getCol = (role: ColumnRole): string => {
        const colIdx = effectiveMapping[role];
        if (colIdx === null || colIdx === undefined) return "";
        return formatCellValue(rawRow[colIdx]);
      };

      const name = getCol("cliente");
      if (!name || name.length < 2) return;

      const concello = getCol("concello");
      const provincia = getCol("provincia");
      const direccion = getCol("direccion");
      const ubicacion = getCol("ubicacion");
      const maquina = getCol("maquina");
      const serie = getCol("serie");
      const fechaRaw =
        effectiveMapping.fecha !== null
          ? rawRow[effectiveMapping.fecha]
          : undefined;
      const estado = getCol("estado");
      const tecnico = getCol("tecnico");
      const motivo = getCol("motivo");

      // Teléfonos: principal + TLF 2 + posibles columnas contiguas sin título (como "VECIÑA" o "678902020 JAVI")
      const tlf1Raw = getCol("tlf1");
      const tlf2Raw = getCol("tlf2");
      const tlf3Raw = getCol("tlf3");

      const collectedPhones: AdditionalPhone[] = [];
      const addPhoneList = (list: AdditionalPhone[]) => {
        list.forEach((p) => {
          if (!collectedPhones.some((x) => x.number === p.number)) {
            collectedPhones.push(p);
          }
        });
      };

      // Etiqueta externa potencial en columnas vecinas a TLF 2
      let neighborLabelForTlf2 = "";
      if (effectiveMapping.tlf2 !== null) {
        const endScan =
          effectiveMapping.ubicacion !== null
            ? Math.min(effectiveMapping.ubicacion, effectiveMapping.tlf2 + 3)
            : effectiveMapping.tlf2 + 3;

        for (let c = effectiveMapping.tlf2 + 1; c < endScan; c++) {
          if (c === effectiveMapping.tlf3) continue;
          const neighborVal = formatCellValue(rawRow[c]);
          if (!neighborVal) continue;
          const phonesInNeighbor = extractPhonesFromCell(neighborVal);
          if (phonesInNeighbor.length > 0) {
            addPhoneList(phonesInNeighbor);
          } else if (
            !/[23456789CFGHJMPQRVWX0]{2,8}\+/.test(neighborVal.toUpperCase()) &&
            neighborVal.length <= 40
          ) {
            neighborLabelForTlf2 = neighborVal;
          }
        }
      }

      addPhoneList(extractPhonesFromCell(tlf1Raw));
      addPhoneList(extractPhonesFromCell(tlf2Raw, neighborLabelForTlf2));
      addPhoneList(extractPhonesFromCell(tlf3Raw));

      const primaryPhone = collectedPhones[0]?.number || tlf1Raw || "";
      const additionalPhones = collectedPhones.slice(1, 7);

      // Ubicación geográfica: Plus Code > Coordenadas directas > Concello/Provincia
      const hasLocationText = Boolean(concello || provincia || direccion);
      const refCoords = hasLocationText
        ? resolveGaliciaReferenceCoords(concello, provincia, direccion)
        : warehouseCoordinates;

      let coordinates = refCoords;
      let gpsVerified = false;
      let gpsSource: PreparedExcelRow["gpsSource"] = "concello";

      const plusCoords = decodePlusCode(ubicacion, refCoords);
      if (plusCoords) {
        coordinates = plusCoords;
        gpsVerified = true;
        gpsSource = "pluscode";
      } else {
        const directCoords = parseDirectCoords(ubicacion);
        if (directCoords) {
          coordinates = directCoords;
          gpsVerified = true;
          gpsSource = "coords";
        }
      }

      const villageParts = [direccion, concello, provincia]
        .map((p) => p.trim())
        .filter(Boolean);
      const uniqueVillageParts: string[] = [];
      villageParts.forEach((part) => {
        if (
          !uniqueVillageParts.some(
            (existing) => existing.toLowerCase() === part.toLowerCase()
          )
        ) {
          uniqueVillageParts.push(part);
        }
      });
      const village =
        uniqueVillageParts.join(", ") ||
        ubicacion ||
        concello ||
        "Galicia (sin dirección)";

      const lastServiceDate = parseExcelDateIso(fechaRaw);
      const fechaDisplay = formatCellValue(fechaRaw);
      const noteBits: string[] = [];
      if (fechaDisplay) noteBits.push(`Inst.: ${fechaDisplay}`);
      if (collectedPhones[0]?.label) {
        noteBits.push(`Contacto tlf.1: ${collectedPhones[0].label}`);
      }
      if (motivo) noteBits.push(motivo);
      if (tecnico && !/^(ok|si|no)$/i.test(tecnico)) {
        noteBits.push(`Téc./Nota: ${tecnico}`);
      }

      const detected: AutoOrderDetection | null = classifyExcelRowAction(
        estado,
        tecnico,
        motivo,
        selectedSheet
      );

      out.push({
        rowIndex: idx + 1,
        name,
        village,
        concello: concello || undefined,
        phone: primaryPhone,
        additionalPhones,
        coordinates,
        gpsVerified,
        gpsSource,
        plusCodeRaw: ubicacion || undefined,
        equipmentInfo: maquina,
        serialNumber: serie,
        internalNotes: noteBits.join(" · ").slice(0, 750),
        lastServiceDate,
        autoOrder: detected
          ? {
              serviceType: detected.serviceType,
              priority: detected.priority,
              needsParts: detected.needsParts,
              partsNote: detected.partsNote,
              technicalNotes: detected.technicalNotes,
            }
          : null,
      });
    });

    return out;
  }, [effectiveMapping, sheetData.dataRows, warehouseCoordinates, selectedSheet]);

  const stats = useMemo(() => {
    let plusCodeCount = 0;
    let extraPhonesRows = 0;
    let serialCount = 0;
    let autoOrdersCount = 0;

    preparedRows.forEach((r) => {
      if (r.gpsVerified) plusCodeCount += 1;
      if (r.additionalPhones.length > 0) extraPhonesRows += 1;
      if (r.serialNumber) serialCount += 1;
      if (r.autoOrder) autoOrdersCount += 1;
    });

    return {
      total: preparedRows.length,
      plusCodeCount,
      pendingGpsCount: preparedRows.length - plusCodeCount,
      extraPhonesRows,
      serialCount,
      autoOrdersCount,
    };
  }, [preparedRows]);

  if (!isOpen) return null;

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMsg(null);
    setResultSummary(null);
    setMapping(null);

    try {
      const lowerName = file.name.toLowerCase();
      if (lowerName.endsWith(".xls") && !lowerName.endsWith(".xlsx")) {
        setErrorMsg(
          "El formato antiguo .xls no está soportado por seguridad. Abre el archivo en Excel y guárdalo como .xlsx o .csv."
        );
        return;
      }

      if (lowerName.endsWith(".csv")) {
        const text = await file.text();
        const matrix = parseCsvToMatrix(text);
        if (matrix.length === 0) {
          setErrorMsg("El archivo CSV no contiene filas legibles.");
          return;
        }
        setSheetsData({ CSV: matrix });
        setSheetNames(["CSV"]);
        setSelectedSheet("CSV");
        setFileName(file.name);
        return;
      }

      const sheets = await readXlsxFile(file);
      if (!sheets || sheets.length === 0) {
        setErrorMsg("El archivo Excel no contiene ninguna hoja legible.");
        return;
      }

      const nextData: Record<string, unknown[][]> = {};
      const nextNames: string[] = [];
      for (const s of sheets) {
        const sheetName = s.sheet || `Hoja ${nextNames.length + 1}`;
        nextNames.push(sheetName);
        nextData[sheetName] = (s.data || []).map((row) =>
          row.map((cell) => (cell === null || cell === undefined ? "" : cell))
        );
      }

      setSheetsData(nextData);
      setSheetNames(nextNames);
      setSelectedSheet(nextNames[0]);
      setFileName(file.name);
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? `No se pudo leer el Excel: ${err.message}`
          : "No se pudo leer el archivo seleccionado."
      );
    }
  };

  const handleRunImport = async () => {
    if (preparedRows.length === 0 || isImporting) return;
    setIsImporting(true);
    setErrorMsg(null);
    setResultSummary(null);

    const chunkSize = 100;
    let totalInserted = 0;
    let totalUpdated = 0;
    let totalOrders = 0;
    let totalVerifiedGps = 0;

    try {
      for (let i = 0; i < preparedRows.length; i += chunkSize) {
        const chunk = preparedRows.slice(i, i + chunkSize).map((r) => ({
          name: r.name,
          village: r.village,
          concello: r.concello,
          phone: r.phone,
          additionalPhones: r.additionalPhones,
          coordinates: r.coordinates,
          gpsVerified: r.gpsVerified,
          equipmentInfo: r.equipmentInfo,
          serialNumber: r.serialNumber,
          internalNotes: r.internalNotes,
          lastServiceDate: r.lastServiceDate,
          autoOrder: createOrders ? r.autoOrder : null,
        }));

        const batchNum = Math.floor(i / chunkSize) + 1;
        const totalBatches = Math.ceil(preparedRows.length / chunkSize);
        setProgressText(
          `Cifrando y subiendo lote ${batchNum} de ${totalBatches} (${Math.min(
            i + chunkSize,
            preparedRows.length
          )} / ${preparedRows.length} clientes)...`
        );

        const res = await cloudApi.importExcelBatch(chunk, createOrders);
        totalInserted += res.insertedCount;
        totalUpdated += res.updatedCount;
        totalOrders += res.createdOrdersCount;
        totalVerifiedGps += res.verifiedGpsCount;
      }

      setResultSummary({
        insertedCount: totalInserted,
        updatedCount: totalUpdated,
        createdOrdersCount: totalOrders,
        verifiedGpsCount: totalVerifiedGps,
      });
      await onImported();
    } catch (err) {
      if (err instanceof CloudApiError) {
        setErrorMsg(err.message);
      } else {
        setErrorMsg(
          err instanceof Error ? err.message : "Error importando filas."
        );
      }
    } finally {
      setIsImporting(false);
      setProgressText("");
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Importar Excel de clientes y mantenimientos"
    >
      <div className="w-full max-w-4xl max-h-[92vh] bg-slate-900 border border-white/[0.1] rounded-3xl shadow-2xl flex flex-col overflow-hidden">
        {/* Cabecera */}
        <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between gap-3 bg-slate-950/60">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-2xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center shrink-0">
              <FileSpreadsheet className="w-5 h-5 text-emerald-400" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base sm:text-lg font-black text-white truncate">
                Importar Excel de Clientes y Mantenimientos
              </h2>
              <p className="text-xs text-slate-400 truncate">
                Decodifica Plus Codes a GPS, detecta teléfonos extra y Nº de serie.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            disabled={isImporting}
            className="p-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white transition shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Cuerpo */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {/* Subida de archivo */}
          <label className="flex flex-col sm:flex-row items-center justify-between gap-3 p-4 rounded-2xl border-2 border-dashed border-emerald-500/35 bg-emerald-500/[0.05] hover:bg-emerald-500/[0.09] cursor-pointer transition">
            <div className="flex items-center gap-3">
              <Upload className="w-5 h-5 text-emerald-400 shrink-0" />
              <div className="text-xs sm:text-sm">
                <div className="font-bold text-white">
                  {fileName || "Seleccionar archivo Excel (.xlsx o .csv)"}
                </div>
                <div className="text-slate-400">
                  El archivo se lee en tu navegador y se cifra (AES-256) al subir a Supabase.
                </div>
              </div>
            </div>
            <span className="px-3.5 py-2 rounded-xl bg-emerald-500 text-slate-950 font-bold text-xs shrink-0">
              {fileName ? "Cambiar archivo" : "Elegir Excel"}
            </span>
            <input
              type="file"
              accept=".xlsx,.csv"
              onChange={handleFileChange}
              className="hidden"
            />
          </label>

          {/* Selector de hoja y mapeo */}
          {sheetsData && effectiveMapping && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
                <div>
                  <label className="block text-xs font-bold text-slate-300 mb-1">
                    Hoja del libro Excel
                  </label>
                  <select
                    value={selectedSheet}
                    onChange={(e) => {
                      setSelectedSheet(e.target.value);
                      setMapping(null);
                      setResultSummary(null);
                    }}
                    className="w-full h-10 px-3 rounded-xl bg-slate-950 border border-white/[0.1] text-sm text-white outline-none focus:border-amber-500"
                  >
                    {sheetNames.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="text-xs text-slate-400 bg-slate-950/60 border border-white/[0.06] rounded-xl p-2.5">
                  Detectados{" "}
                  <strong className="text-white">{stats.total}</strong> clientes
                  ·{" "}
                  <strong className="text-emerald-300">
                    {stats.plusCodeCount}
                  </strong>{" "}
                  con Plus Code/GPS exacto ·{" "}
                  <strong className="text-rose-300">
                    {stats.pendingGpsCount}
                  </strong>{" "}
                  solo concello (GPS pendiente).
                </div>
              </div>

              {/* Resumen de columnas mapeadas */}
              <details className="rounded-2xl bg-slate-950/60 border border-white/[0.08] p-3.5">
                <summary className="text-xs font-bold text-slate-200 cursor-pointer flex items-center justify-between">
                  <span>Ajustar mapeo de columnas detectado</span>
                  <span className="text-[11px] font-normal text-slate-400">
                    (Pulsa si alguna columna tiene otro nombre)
                  </span>
                </summary>
                <div className="mt-3 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2.5">
                  {COLUMN_LABELS.map(({ key, label }) => (
                    <div key={key}>
                      <label className="block text-[11px] text-slate-400 mb-1 truncate">
                        {label}
                      </label>
                      <select
                        value={effectiveMapping[key] ?? ""}
                        onChange={(e) => {
                          const val =
                            e.target.value === ""
                              ? null
                              : Number(e.target.value);
                          setMapping({
                            ...effectiveMapping,
                            [key]: val,
                          });
                        }}
                        className="w-full h-8 px-2 rounded-lg bg-slate-900 border border-white/[0.08] text-xs text-white outline-none"
                      >
                        <option value="">-- Ignorar --</option>
                        {sheetData.headers.map((h, i) => (
                          <option key={i} value={i}>
                            {h}
                          </option>
                        ))}
                      </select>
                    </div>
                  ))}
                </div>
              </details>

              {/* Casilla opcional: Generación automática de avisos */}
              <div className="p-4 rounded-2xl bg-amber-500/[0.08] border border-amber-500/30 space-y-2">
                <label className="flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={createOrders}
                    onChange={(e) => setCreateOrders(e.target.checked)}
                    className="mt-0.5 w-4 h-4 accent-amber-500 rounded cursor-pointer shrink-0"
                  />
                  <div className="text-xs space-y-1">
                    <div className="font-bold text-amber-200 flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                      <span>
                        Generar avisos pendientes automáticamente desde el Excel
                        (gallego/castellano)
                      </span>
                    </div>
                    <p className="text-slate-300 leading-relaxed">
                      Si marcas esta casilla, se crearán{" "}
                      <strong className="text-white">
                        {stats.autoOrdersCount} partes en cola
                      </strong>{" "}
                      para filas con frases como{" "}
                      <em>
                        &quot;ir facer mantemento / limpeza&quot;, &quot;peza pendente&quot;,
                        &quot;non funciona&quot;, &quot;SI&quot; sin &quot;OK&quot;
                      </em>
                      . Ignora automáticamente negativos en gallego como{" "}
                      <em>
                        &quot;non lle fai falta&quot;, &quot;non quere&quot;, &quot;xa avisa el&quot;,
                        &quot;xa non a usa&quot;
                      </em>
                      .
                    </p>
                  </div>
                </label>
              </div>

              {/* Previsualización */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-bold text-slate-200">
                    Vista previa (primeras 5 filas válidas de {stats.total})
                  </span>
                  <div className="flex flex-wrap gap-2 text-[11px] text-slate-400">
                    <span className="inline-flex items-center gap-1">
                      <Wrench className="w-3 h-3 text-amber-400" />
                      {stats.serialCount} con Nº serie
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <Phone className="w-3 h-3 text-sky-400" />
                      {stats.extraPhonesRows} con 2º/3º tlf.
                    </span>
                  </div>
                </div>

                <div className="overflow-x-auto rounded-2xl border border-white/[0.08]">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead className="bg-slate-950/90 text-slate-400 text-[11px]">
                      <tr>
                        <th className="p-2.5">Cliente</th>
                        <th className="p-2.5">Máquina / Serie</th>
                        <th className="p-2.5">Teléfonos</th>
                        <th className="p-2.5">Ubicación / GPS</th>
                        {createOrders && <th className="p-2.5">Aviso auto</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/[0.06] bg-slate-900/50">
                      {preparedRows.slice(0, 5).map((r) => (
                        <tr key={r.rowIndex}>
                          <td className="p-2.5 font-semibold text-white">
                            {r.name}
                          </td>
                          <td className="p-2.5 text-slate-300">
                            <div>{r.equipmentInfo || "-"}</div>
                            {r.serialNumber && (
                              <div className="text-[11px] font-mono text-amber-300">
                                S/N: {r.serialNumber}
                              </div>
                            )}
                          </td>
                          <td className="p-2.5 text-sky-300">
                            <div>{r.phone || "-"}</div>
                            {r.additionalPhones.map((ap, i) => (
                              <div
                                key={i}
                                className="text-[11px] text-slate-400"
                              >
                                {ap.number}
                                {ap.label ? ` (${ap.label})` : ""}
                              </div>
                            ))}
                          </td>
                          <td className="p-2.5">
                            <div className="text-slate-300 max-w-[200px] truncate">
                              {r.village}
                            </div>
                            <span
                              className={`inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded mt-0.5 ${
                                r.gpsVerified
                                  ? "bg-emerald-500/15 text-emerald-300"
                                  : "bg-rose-500/15 text-rose-300"
                              }`}
                            >
                              <MapPin className="w-2.5 h-2.5" />
                              {r.gpsSource === "pluscode"
                                ? `Plus Code (${r.plusCodeRaw})`
                                : r.gpsSource === "coords"
                                ? "GPS directo"
                                : "Concello (GPS pend.)"}
                            </span>
                          </td>
                          {createOrders && (
                            <td className="p-2.5">
                              {r.autoOrder ? (
                                <span className="px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 text-[11px] font-semibold">
                                  {r.autoOrder.needsParts
                                    ? "Repuesto"
                                    : r.autoOrder.serviceType}
                                </span>
                              ) : (
                                <span className="text-slate-500">-</span>
                              )}
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}

          {errorMsg && (
            <div className="p-3.5 rounded-2xl bg-rose-500/15 border border-rose-500/40 text-xs text-rose-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {progressText && (
            <div className="p-3.5 rounded-2xl bg-sky-500/15 border border-sky-500/35 text-xs text-sky-200 flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin text-sky-400 shrink-0" />
              <span>{progressText}</span>
            </div>
          )}

          {resultSummary && (
            <div className="p-4 rounded-2xl bg-emerald-500/15 border border-emerald-500/40 text-xs text-emerald-100 space-y-1">
              <div className="font-bold text-emerald-300 flex items-center gap-1.5 text-sm">
                <CheckCircle2 className="w-4 h-4" />
                <span>Importación completada y cifrada en la nube</span>
              </div>
              <p>
                Clientes nuevos:{" "}
                <strong>{resultSummary.insertedCount}</strong> · Clientes
                actualizados (deduplicados):{" "}
                <strong>{resultSummary.updatedCount}</strong> · GPS exactos por
                Plus Code: <strong>{resultSummary.verifiedGpsCount}</strong>
                {createOrders
                  ? ` · Avisos generados: ${resultSummary.createdOrdersCount}`
                  : ""}
              </p>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-4 border-t border-white/[0.08] bg-slate-950/60 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            disabled={isImporting}
            className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold transition"
          >
            {resultSummary ? "Cerrar" : "Cancelar"}
          </button>
          <button
            type="button"
            onClick={handleRunImport}
            disabled={isImporting || preparedRows.length === 0}
            className="px-5 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-40 text-slate-950 text-xs font-black flex items-center gap-2 transition"
          >
            {isImporting ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Upload className="w-4 h-4" />
            )}
            <span>
              {isImporting
                ? "Importando..."
                : `Importar ${preparedRows.length} clientes`}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
