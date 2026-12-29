import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  isValidIsoCalendarDate,
  isValidTurkishIdentityNumber,
  type CreateHrEmployeeInput,
  type HrEmployeeListItem,
  type SalaryType,
  type UpdateHrEmployeeInput,
} from "@omni-commerce/shared-contracts";
import {
  apiHrCreateEmployee,
  apiHrDeleteEmployee,
  apiHrListEmployees,
  apiHrRevealEmployee,
  apiHrUpdateEmployee,
} from "../utils/api";
import { IconPlus } from "./Icons";

interface HrPageProps {
  readonly gatewayUrl: string;
  readonly sessionToken: string | null;
}

type HrTab = "employees";
type EmployeeStatusFilter = "all" | "active" | "terminated";

/**
 * Parses a Turkish/standard decimal salary string (e.g. "42.500,50" or "42500.50")
 * into integer minor units (kuruş) without float rounding drift (Rule 8).
 */
function parseSalaryInputToMinor(raw: string): number | null {
  const cleaned = raw.trim().replace(/\s+/g, "").replace(/₺|TL/gi, "");
  if (!cleaned) return null;
  let normalized = cleaned;
  if (cleaned.includes(",") && cleaned.includes(".")) {
    // e.g. 42.500,50 -> 42500.50
    normalized = cleaned.replace(/\./g, "").replace(",", ".");
  } else if (cleaned.includes(",")) {
    normalized = cleaned.replace(",", ".");
  } else if (/^\d{1,3}(\.\d{3})+$/.test(cleaned)) {
    // e.g. 42.500 -> 42500
    normalized = cleaned.replace(/\./g, "");
  }
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(normalized);
  if (!match || !match[1]) return null;
  const whole = Number.parseInt(match[1], 10);
  const fracStr = (match[2] ?? "").padEnd(2, "0");
  const frac = Number.parseInt(fracStr || "0", 10);
  if (!Number.isSafeInteger(whole) || !Number.isSafeInteger(frac)) return null;
  const totalMinor = whole * 100 + frac;
  return totalMinor > 0 ? totalMinor : null;
}

function formatMinorToInput(minor: number): string {
  const whole = Math.floor(minor / 100);
  const frac = minor % 100;
  return frac === 0 ? String(whole) : `${whole},${String(frac).padStart(2, "0")}`;
}

function formatMinorCurrency(minor: number, currency: string): string {
  const whole = Math.floor(minor / 100);
  const frac = minor % 100;
  const formattedWhole = whole.toLocaleString("tr-TR");
  const symbol = currency === "TRY" ? "₺" : currency;
  return `${formattedWhole},${String(frac).padStart(2, "0")} ${symbol}`;
}

function formatDateTr(isoDate: string | null): string {
  if (!isoDate) return "—";
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) return isoDate;
  return `${m[3]}.${m[2]}.${m[1]}`;
}

function createIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `hr_${crypto.randomUUID()}`;
  }
  return `hr_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

export function HrPage({ gatewayUrl, sessionToken }: HrPageProps) {
  const [activeTab, setActiveTab] = useState<HrTab>("employees");
  const [employees, setEmployees] = useState<readonly HrEmployeeListItem[]>([]);
  const [counts, setCounts] = useState<{ total: number; active: number; terminated: number }>({
    total: 0,
    active: 0,
    terminated: 0,
  });
  const [statusFilter, setStatusFilter] = useState<EmployeeStatusFilter>("all");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // KVKK: Salaries & T.C. numbers are masked by default and kept ONLY in ephemeral RAM state on explicit click
  const [revealedSalaries, setRevealedSalaries] = useState<Record<string, number>>({});
  const [revealedTcs, setRevealedTcs] = useState<Record<string, string>>({});
  const [revealingKey, setRevealingKey] = useState<string | null>(null);

  // Create / Edit Form State
  const [formOpen, setFormOpen] = useState<boolean>(false);
  const [editingEmployee, setEditingEmployee] = useState<HrEmployeeListItem | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => createIdempotencyKey());
  const [fullName, setFullName] = useState<string>("");
  const [tcNo, setTcNo] = useState<string>("");
  const [birthDate, setBirthDate] = useState<string>("");
  const [hireDate, setHireDate] = useState<string>("");
  const [terminationDate, setTerminationDate] = useState<string>("");
  const [salaryInput, setSalaryInput] = useState<string>("");
  const [salaryType, setSalaryType] = useState<SalaryType>("net");
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const loadSeqRef = useRef<number>(0);

  const loadEmployees = useCallback(async () => {
    if (!gatewayUrl.trim() || !sessionToken) return;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setErrorMsg(null);
    const res = await apiHrListEmployees(gatewayUrl, sessionToken, {
      status: statusFilter,
      search: searchQuery.trim(),
    });
    if (seq !== loadSeqRef.current) return;
    setLoading(false);
    if (!res.ok || !res.data) {
      setErrorMsg(res.errorMessage || "Personel listesi alınamadı.");
      return;
    }
    setEmployees(res.data.employees);
    setCounts({
      total: res.data.totalCount,
      active: res.data.activeCount,
      terminated: res.data.terminatedCount,
    });
  }, [gatewayUrl, sessionToken, statusFilter, searchQuery]);

  useEffect(() => {
    void loadEmployees();
  }, [loadEmployees]);

  // Clear revealed sensitive values when leaving or changing tenant/session
  useEffect(() => {
    setRevealedSalaries({});
    setRevealedTcs({});
  }, [sessionToken]);

  const resetForm = () => {
    setEditingEmployee(null);
    setIdempotencyKey(createIdempotencyKey());
    setFullName("");
    setTcNo("");
    setBirthDate("");
    setHireDate("");
    setTerminationDate("");
    setSalaryInput("");
    setSalaryType("net");
  };

  const openCreateForm = () => {
    resetForm();
    setErrorMsg(null);
    setNotice(null);
    setFormOpen(true);
  };

  const openEditForm = async (emp: HrEmployeeListItem) => {
    if (!sessionToken) return;
    setErrorMsg(null);
    setNotice(null);
    setRevealingKey(`edit:${emp.id}`);
    const revealRes = await apiHrRevealEmployee(gatewayUrl, sessionToken, emp.id, "all");
    setRevealingKey(null);
    if (!revealRes.ok || !revealRes.data || !revealRes.data.tcNo || !revealRes.data.salaryMinor) {
      setErrorMsg(revealRes.errorMessage || "Düzenleme için personel bilgileri çözülemedi.");
      return;
    }
    setEditingEmployee(emp);
    setFullName(emp.fullName);
    setTcNo(revealRes.data.tcNo);
    setBirthDate(emp.birthDate);
    setHireDate(emp.hireDate);
    setTerminationDate(emp.terminationDate ?? "");
    setSalaryInput(formatMinorToInput(revealRes.data.salaryMinor));
    setSalaryType(emp.salaryType);
    setFormOpen(true);
  };

  const handleToggleSalaryReveal = async (emp: HrEmployeeListItem) => {
    if (!sessionToken) return;
    if (revealedSalaries[emp.id] !== undefined) {
      setRevealedSalaries((prev) => {
        const next = { ...prev };
        delete next[emp.id];
        return next;
      });
      return;
    }
    const key = `salary:${emp.id}`;
    setRevealingKey(key);
    setErrorMsg(null);
    const res = await apiHrRevealEmployee(gatewayUrl, sessionToken, emp.id, "salary");
    setRevealingKey(null);
    if (!res.ok || !res.data || res.data.salaryMinor === undefined) {
      setErrorMsg(res.errorMessage || "Ücret bilgisi görüntülenemedi.");
      return;
    }
    const revealedMinor = res.data.salaryMinor;
    setRevealedSalaries((prev) => ({ ...prev, [emp.id]: revealedMinor }));
  };

  const handleToggleTcReveal = async (emp: HrEmployeeListItem) => {
    if (!sessionToken) return;
    if (revealedTcs[emp.id] !== undefined) {
      setRevealedTcs((prev) => {
        const next = { ...prev };
        delete next[emp.id];
        return next;
      });
      return;
    }
    const key = `tc:${emp.id}`;
    setRevealingKey(key);
    setErrorMsg(null);
    const res = await apiHrRevealEmployee(gatewayUrl, sessionToken, emp.id, "tc");
    setRevealingKey(null);
    if (!res.ok || !res.data || !res.data.tcNo) {
      setErrorMsg(res.errorMessage || "T.C. Kimlik Numarası görüntülenemedi.");
      return;
    }
    const revealedTc = res.data.tcNo;
    setRevealedTcs((prev) => ({ ...prev, [emp.id]: revealedTc }));
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!sessionToken) {
      setErrorMsg("İşlem için aktif oturum gereklidir.");
      return;
    }
    setErrorMsg(null);
    setNotice(null);

    const trimmedName = fullName.trim();
    const trimmedTc = tcNo.trim();
    if (trimmedName.length < 2) {
      setErrorMsg("Ad Soyad en az 2 karakter olmalıdır.");
      return;
    }
    if (!isValidTurkishIdentityNumber(trimmedTc)) {
      setErrorMsg("Geçerli bir 11 haneli T.C. Kimlik Numarası girin.");
      return;
    }
    if (!isValidIsoCalendarDate(birthDate)) {
      setErrorMsg("Geçerli bir doğum tarihi seçin.");
      return;
    }
    if (!isValidIsoCalendarDate(hireDate)) {
      setErrorMsg("Geçerli bir işe giriş tarihi seçin.");
      return;
    }
    if (birthDate >= hireDate) {
      setErrorMsg("Doğum tarihi işe giriş tarihinden önce olmalıdır.");
      return;
    }
    const normTerm = terminationDate.trim() || null;
    if (normTerm) {
      if (!isValidIsoCalendarDate(normTerm)) {
        setErrorMsg("Geçerli bir işten çıkış tarihi seçin.");
        return;
      }
      if (normTerm < hireDate) {
        setErrorMsg("İşten çıkış tarihi işe giriş tarihinden önce olamaz.");
        return;
      }
    }
    const salaryMinor = parseSalaryInputToMinor(salaryInput);
    if (!salaryMinor) {
      setErrorMsg("Geçerli bir ücret tutarı girin (ör. 35000 veya 35.000,50).");
      return;
    }

    setSaving(true);
    if (editingEmployee) {
      const payload: UpdateHrEmployeeInput = {
        fullName: trimmedName,
        tcNo: trimmedTc,
        birthDate,
        hireDate,
        terminationDate: normTerm,
        salaryMinor,
        salaryType,
        currency: "TRY",
        expectedUpdatedAt: editingEmployee.updatedAtIso,
      };
      const res = await apiHrUpdateEmployee(gatewayUrl, sessionToken, editingEmployee.id, payload);
      setSaving(false);
      if (!res.ok) {
        setErrorMsg(res.errorMessage || "Personel kaydı güncellenemedi.");
        return;
      }
      // Clear cached reveal for this employee so updated values are re-fetched on click
      setRevealedSalaries((prev) => {
        const next = { ...prev };
        delete next[editingEmployee.id];
        return next;
      });
      setRevealedTcs((prev) => {
        const next = { ...prev };
        delete next[editingEmployee.id];
        return next;
      });
      setNotice("Personel kaydı başarıyla güncellendi.");
      setFormOpen(false);
      resetForm();
      void loadEmployees();
    } else {
      const payload: CreateHrEmployeeInput = {
        fullName: trimmedName,
        tcNo: trimmedTc,
        birthDate,
        hireDate,
        terminationDate: normTerm,
        salaryMinor,
        salaryType,
        currency: "TRY",
        idempotencyKey,
      };
      const res = await apiHrCreateEmployee(gatewayUrl, sessionToken, payload);
      setSaving(false);
      if (!res.ok) {
        setErrorMsg(res.errorMessage || "Personel kaydı oluşturulamadı.");
        return;
      }
      setNotice("Yeni personel kaydı başarıyla eklendi.");
      setFormOpen(false);
      resetForm();
      void loadEmployees();
    }
  };

  const handleDelete = async (emp: HrEmployeeListItem) => {
    if (!sessionToken) return;
    const confirmed = window.confirm(
      `"${emp.fullName}" personel kaydını kalıcı olarak silmek istediğinize emin misiniz?`,
    );
    if (!confirmed) return;
    setDeletingId(emp.id);
    setErrorMsg(null);
    setNotice(null);
    const res = await apiHrDeleteEmployee(gatewayUrl, sessionToken, emp.id);
    setDeletingId(null);
    if (!res.ok) {
      setErrorMsg(res.errorMessage || "Personel kaydı silinemedi.");
      return;
    }
    setRevealedSalaries((prev) => {
      const next = { ...prev };
      delete next[emp.id];
      return next;
    });
    setRevealedTcs((prev) => {
      const next = { ...prev };
      delete next[emp.id];
      return next;
    });
    setNotice("Personel kaydı silindi.");
    void loadEmployees();
  };

  if (!gatewayUrl.trim() || !sessionToken) {
    return (
      <section className="card">
        <div className="empty-state">
          <strong>İnsan Kaynakları — Canlı Bağlantı Gerekli</strong>
          <span>
            KVKK gereği personel ve ücret verileri yalnızca canlı Cloudflare Workers bağlantısı üzerinden şifreli olarak yönetilir.
          </span>
        </div>
      </section>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
      {/* Department Tabs */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
          <button
            type="button"
            className={activeTab === "employees" ? "btn btn-primary" : "btn btn-secondary"}
            onClick={() => setActiveTab("employees")}
          >
            Personel Kaydı ({counts.total})
          </button>
        </div>

        {activeTab === "employees" && (
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            <button type="button" className="btn btn-secondary" onClick={() => void loadEmployees()} disabled={loading}>
              {loading ? "Yenileniyor..." : "Yenile"}
            </button>
            <button type="button" className="btn btn-primary" onClick={openCreateForm}>
              <IconPlus /> Yeni Personel Ekle
            </button>
          </div>
        )}
      </div>

      {/* Summary KPIs */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
          gap: "12px",
        }}
      >
        <div className="card" style={{ padding: "14px 16px" }}>
          <div style={{ fontSize: "12px", opacity: 0.72 }}>Toplam Personel</div>
          <div style={{ fontSize: "22px", fontWeight: 700, marginTop: "4px" }}>{counts.total}</div>
        </div>
        <div className="card" style={{ padding: "14px 16px" }}>
          <div style={{ fontSize: "12px", opacity: 0.72 }}>Aktif Çalışan</div>
          <div style={{ fontSize: "22px", fontWeight: 700, marginTop: "4px", color: "#22c55e" }}>{counts.active}</div>
        </div>
        <div className="card" style={{ padding: "14px 16px" }}>
          <div style={{ fontSize: "12px", opacity: 0.72 }}>İşten Ayrılan</div>
          <div style={{ fontSize: "22px", fontWeight: 700, marginTop: "4px", opacity: 0.8 }}>{counts.terminated}</div>
        </div>
      </div>

      {errorMsg && (
        <div
          className="card"
          style={{
            padding: "12px 14px",
            borderColor: "rgba(239, 68, 68, 0.45)",
            background: "rgba(239, 68, 68, 0.1)",
            color: "#fca5a5",
          }}
        >
          {errorMsg}
        </div>
      )}

      {notice && (
        <div
          className="card"
          style={{
            padding: "12px 14px",
            borderColor: "rgba(34, 197, 94, 0.45)",
            background: "rgba(34, 197, 94, 0.1)",
            color: "#86efac",
          }}
        >
          {notice}
        </div>
      )}

      {/* Create / Edit Employee Form */}
      {formOpen && (
        <section className="card" style={{ padding: "18px" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "14px" }}>
            <h3 style={{ margin: 0, fontSize: "16px" }}>
              {editingEmployee ? "Personel Kaydını Düzenle" : "Yeni Personel Kaydı"}
            </h3>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                setFormOpen(false);
                resetForm();
              }}
              disabled={saving}
            >
              İptal
            </button>
          </div>

          <form onSubmit={(e) => void handleSubmit(e)}>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))",
                gap: "12px",
              }}
            >
              <label style={{ display: "flex", flexDirection: "column", gap: "6px", fontSize: "13px" }}>
                <span>Ad Soyad *</span>
                <input
                  className="input"
                  type="text"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Örn. Ayşe Demir"
                  maxLength={120}
                  required
                />
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: "6px", fontSize: "13px" }}>
                <span>T.C. Kimlik No *</span>
                <input
                  className="input"
                  type="text"
                  inputMode="numeric"
                  value={tcNo}
                  onChange={(e) => setTcNo(e.target.value.replace(/\D/g, "").slice(0, 11))}
                  placeholder="11 haneli T.C. Kimlik No"
                  maxLength={11}
                  required
                />
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: "6px", fontSize: "13px" }}>
                <span>Doğum Tarihi *</span>
                <input
                  className="input"
                  type="date"
                  value={birthDate}
                  onChange={(e) => setBirthDate(e.target.value)}
                  required
                />
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: "6px", fontSize: "13px" }}>
                <span>İşe Giriş Tarihi *</span>
                <input
                  className="input"
                  type="date"
                  value={hireDate}
                  onChange={(e) => setHireDate(e.target.value)}
                  required
                />
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: "6px", fontSize: "13px" }}>
                <span>İşten Çıkış Tarihi (Opsiyonel)</span>
                <input
                  className="input"
                  type="date"
                  value={terminationDate}
                  onChange={(e) => setTerminationDate(e.target.value)}
                />
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: "6px", fontSize: "13px" }}>
                <span>Ücret (TRY) *</span>
                <input
                  className="input"
                  type="text"
                  inputMode="decimal"
                  value={salaryInput}
                  onChange={(e) => setSalaryInput(e.target.value)}
                  placeholder="Örn. 35000 veya 35.000,50"
                  required
                />
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: "6px", fontSize: "13px" }}>
                <span>Ücret Tipi (Net / Brüt) *</span>
                <select
                  className="input"
                  value={salaryType}
                  onChange={(e) => setSalaryType(e.target.value === "gross" ? "gross" : "net")}
                >
                  <option value="net">Net</option>
                  <option value="gross">Brüt</option>
                </select>
              </label>
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "16px" }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setFormOpen(false);
                  resetForm();
                }}
                disabled={saving}
              >
                Vazgeç
              </button>
              <button type="submit" className="btn btn-primary" disabled={saving}>
                {saving ? "Kaydediliyor..." : editingEmployee ? "Değişiklikleri Kaydet" : "Personeli Kaydet"}
              </button>
            </div>
          </form>
        </section>
      )}

      {/* Employee List */}
      <section className="card" style={{ padding: "16px" }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "10px",
            marginBottom: "14px",
          }}
        >
          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
            <button
              type="button"
              className={statusFilter === "all" ? "btn btn-primary" : "btn btn-secondary"}
              onClick={() => setStatusFilter("all")}
            >
              Tümü ({counts.total})
            </button>
            <button
              type="button"
              className={statusFilter === "active" ? "btn btn-primary" : "btn btn-secondary"}
              onClick={() => setStatusFilter("active")}
            >
              Aktif ({counts.active})
            </button>
            <button
              type="button"
              className={statusFilter === "terminated" ? "btn btn-primary" : "btn btn-secondary"}
              onClick={() => setStatusFilter("terminated")}
            >
              İşten Ayrılan ({counts.terminated})
            </button>
          </div>

          <input
            className="input"
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Ad soyad ile ara..."
            style={{ minWidth: "220px", maxWidth: "300px" }}
          />
        </div>

        <div style={{ fontSize: "12px", opacity: 0.72, marginBottom: "10px" }}>
          KVKK koruması: T.C. Kimlik No ve ücret bilgileri veritabanında şifreli tutulur, listede maskeli gelir; görmek için ilgili alana tıklayın.
        </div>

        {loading && employees.length === 0 ? (
          <div className="empty-state">
            <strong>Personel kayıtları yükleniyor...</strong>
          </div>
        ) : employees.length === 0 ? (
          <div className="empty-state">
            <strong>Henüz personel kaydı bulunmuyor</strong>
            <span>Sağ üstteki &ldquo;Yeni Personel Ekle&rdquo; butonundan ilk personel kaydını oluşturabilirsiniz.</span>
          </div>
        ) : (
          <div className="table-wrap" style={{ overflowX: "auto" }}>
            <table className="data-table" style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr>
                  <th style={{ textAlign: "left", padding: "10px 8px" }}>Ad Soyad</th>
                  <th style={{ textAlign: "left", padding: "10px 8px" }}>T.C. Kimlik No</th>
                  <th style={{ textAlign: "left", padding: "10px 8px" }}>Doğum Tarihi</th>
                  <th style={{ textAlign: "left", padding: "10px 8px" }}>İşe Giriş</th>
                  <th style={{ textAlign: "left", padding: "10px 8px" }}>İşten Çıkış</th>
                  <th style={{ textAlign: "left", padding: "10px 8px" }}>Ücret</th>
                  <th style={{ textAlign: "left", padding: "10px 8px" }}>Tip</th>
                  <th style={{ textAlign: "left", padding: "10px 8px" }}>Durum</th>
                  <th style={{ textAlign: "right", padding: "10px 8px" }}>İşlemler</th>
                </tr>
              </thead>
              <tbody>
                {employees.map((emp) => {
                  const revealedSalary = revealedSalaries[emp.id];
                  const revealedTc = revealedTcs[emp.id];
                  const isRevealingSalary = revealingKey === `salary:${emp.id}`;
                  const isRevealingTc = revealingKey === `tc:${emp.id}`;
                  const isOpeningEdit = revealingKey === `edit:${emp.id}`;
                  return (
                    <tr key={emp.id}>
                      <td style={{ padding: "10px 8px", fontWeight: 600 }}>{emp.fullName}</td>
                      <td style={{ padding: "10px 8px" }}>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          style={{ padding: "3px 8px", fontSize: "12px", fontFamily: "monospace" }}
                          title={revealedTc ? "Gizlemek için tıklayın" : "T.C. Kimlik No görmek için tıklayın"}
                          disabled={isRevealingTc}
                          onClick={() => void handleToggleTcReveal(emp)}
                        >
                          {isRevealingTc ? "..." : revealedTc ?? emp.tcNoMasked}
                        </button>
                      </td>
                      <td style={{ padding: "10px 8px", whiteSpace: "nowrap" }}>{formatDateTr(emp.birthDate)}</td>
                      <td style={{ padding: "10px 8px", whiteSpace: "nowrap" }}>{formatDateTr(emp.hireDate)}</td>
                      <td style={{ padding: "10px 8px", whiteSpace: "nowrap" }}>{formatDateTr(emp.terminationDate)}</td>
                      <td style={{ padding: "10px 8px", whiteSpace: "nowrap" }}>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          style={{ padding: "3px 9px", fontSize: "12px", fontFamily: "monospace" }}
                          title={
                            revealedSalary !== undefined
                              ? "Ücreti gizlemek için tıklayın"
                              : "Ücreti görmek için tıklayın"
                          }
                          disabled={isRevealingSalary}
                          onClick={() => void handleToggleSalaryReveal(emp)}
                        >
                          {isRevealingSalary
                            ? "..."
                            : revealedSalary !== undefined
                              ? formatMinorCurrency(revealedSalary, emp.currency)
                              : "•••••• ₺"}
                        </button>
                      </td>
                      <td style={{ padding: "10px 8px" }}>
                        <span className="badge">{emp.salaryType === "net" ? "Net" : "Brüt"}</span>
                      </td>
                      <td style={{ padding: "10px 8px" }}>
                        <span
                          className="badge"
                          style={
                            emp.isActive
                              ? { background: "rgba(34,197,94,0.16)", color: "#4ade80" }
                              : { background: "rgba(148,163,184,0.16)", color: "#94a3b8" }
                          }
                        >
                          {emp.isActive ? "Aktif" : "Ayrıldı"}
                        </span>
                      </td>
                      <td style={{ padding: "10px 8px", textAlign: "right", whiteSpace: "nowrap" }}>
                        <div style={{ display: "inline-flex", gap: "6px" }}>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ padding: "4px 10px", fontSize: "12px" }}
                            disabled={isOpeningEdit}
                            onClick={() => void openEditForm(emp)}
                          >
                            {isOpeningEdit ? "Açılıyor..." : "Düzenle"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ padding: "4px 10px", fontSize: "12px", color: "#f87171" }}
                            disabled={deletingId === emp.id}
                            onClick={() => void handleDelete(emp)}
                          >
                            {deletingId === emp.id ? "Siliniyor..." : "Sil"}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
