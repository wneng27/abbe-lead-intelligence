import {
  createContext,
  useContext,
  useState,
  useCallback,
  useEffect,
  type ReactNode,
} from "react";
import { supabase } from "./supabase";
import {
  fetchOpportunities,
  fetchCompanies,
  fetchDepartments,
  fetchUsers,
  fetchActivityLog,
  fetchAllContacts,
  fetchAllSignals,
  type DbOpportunity,
  type DbCompany,
  type DbDepartment,
  type DbUser,
  type DbActivityLog,
  type DbContact,
  type DbSignal,
} from "./db";
import {
  mapDbPriority,
  mapDbAssessment,
  assessmentToLabel,
  assessmentToTimingLabel,
  type Opportunity,
} from "./opportunities";
import type { SlaWorkflowData } from "./sla";
import { createDeadline, formatSlaTimestamp } from "./sla";
import type { Status, AssessmentLevel } from "./tokens";
import { useAuth } from "./auth";

function formatTimestamp(iso: string): string {
  return formatSlaTimestamp(iso);
}

export interface ActivityEntry {
  id: string;
  user: string;
  role: string;
  action: string;
  opportunityId: string;
  company: string;
  timestamp: string;
  previousStatus: string | null;
  newStatus: string | null;
  reason: string | null;
  department: string | null;
  accountManager: string | null;
}

interface OpportunityUpdate {
  status?: Status;
  previousStatus?: Status | null;
  accountManager?: string | null;
  accountManagerId?: string | null;
  department?: string;
  sla?: SlaWorkflowData;
  lastUpdated?: string;
  department_id?: string | null;
}

interface StoreContextValue {
  getOpportunity: (id: string) => Opportunity | undefined;
  getOpportunities: () => Opportunity[];
  updateOpportunity: (id: string, updates: OpportunityUpdate) => void;
  activityEvents: ActivityEntry[];
  addActivityEvent: (event: ActivityEntry) => void;
  loading: boolean;
  getAccountManagerName: (email: string | null) => string | null;
  getDeptLeaderName: (departmentName: string) => string | null;
  getDepartmentNames: () => { id: string; name: string }[];
  getAccountManagersInDept: (
    departmentName: string,
  ) => {id:string, email: string; name: string }[];
  getAccountManagerOptions: () => { email: string; name: string }[];
}

const StoreContext = createContext<StoreContextValue | null>(null);

function mapDbToOpportunity(
  db: DbOpportunity,
  company: DbCompany | undefined,
  departmentName: string | undefined,
  accountManagerEmail: string | undefined,
  accountManagerName: string | undefined,
  contactsForCompany: DbContact[],
  signalsForCompany: DbSignal[],
): Opportunity {
  const fitLevel = mapDbAssessment(db.fit_score);

  const contact = contactsForCompany[0] ?? null;
  const personLevel: AssessmentLevel = contact
    ? contact.email || contact.phone
      ? "strong"
      : "moderate"
    : "unknown";

  const timingLevel: AssessmentLevel =
    signalsForCompany.length > 0
      ? signalsForCompany.some((s) => s.confidence === "high")
        ? "strong"
        : signalsForCompany.some((s) => s.confidence === "medium")
          ? "moderate"
          : "weak"
      : "unknown";



  return {
    id: db.id,
    company: company?.company_name ?? "Unknown",
    title: company?.company_name ?? "Unknown",
    fit: fitLevel,
    fitLabel: assessmentToLabel(fitLevel, "fit") as Opportunity["fitLabel"],
    fitScore:
      typeof db.fit_score === "number"
        ? db.fit_score
        : (db.fit_score_value ?? null),
    person: personLevel,
    personLabel: assessmentToLabel(
      personLevel,
      "person",
    ) as Opportunity["personLabel"],
    timing: timingLevel,
    timingLabel: assessmentToTimingLabel(timingLevel),
    priority: mapDbPriority(db.priority),
    department: departmentName ?? "Unassigned",
    accountManager: accountManagerEmail ?? null,
    accountManagerId: db.account_manager_id ?? null,
    departmentId: db.department_id ?? null,
    status: db.status as Status,
    previousStatus: db.previous_status as Status | null,
    lastUpdated: formatTimestamp(db.updated_at ?? db.created_at),
    discoveredDate: db.created_at,
    contactName: contact?.name ?? null,
    contactRole: null,
    sla: db.sla ?? {
  department: {
    assignedAt: null,
    deadline: null,
    completedAt: null,
  },
  review: {
    assignedAt: null,
    deadline: null,
    completedAt: null,
  },
},
    totalScore: db.total_score ?? null,
    aiConfidence: db.ai_confidence ?? null,
  };
}

function mapActivityLog(
  log: DbActivityLog,
  uMap: Map<string, DbUser>,
  cMap: Map<string, DbCompany>,
  dMap: Map<string, string>,
  oMap: Map<string, Opportunity>,
  dbOppsByCompany: Map<string, string>,
): ActivityEntry {
  const actor = log.actor_id ? uMap.get(log.actor_id) : undefined;
  const opp = log.opportunity_id ? oMap.get(log.opportunity_id) : undefined;
  const oppCompanyId = opp ? (dbOppsByCompany.get(opp.id) ?? null) : null;
  const company =
    opp?.company ??
    (oppCompanyId ? (cMap.get(oppCompanyId)?.company_name ?? "") : "");
  const role: string = actor
    ? actor.role === "administrator"
      ? "Administrator"
      : actor.role === "sales_leader"
        ? "Sales Department"
        : "Account Manager"
    : "System";

  return {
    id: log.id,
    user: actor?.name ?? "System",
    role,
    action: log.action,
    opportunityId: log.opportunity_id ?? "",
    company,
    timestamp: log.timestamp,
    previousStatus: null,
    newStatus: null,
    reason: null,
    department: opp?.department ?? null,
    accountManager: opp?.accountManager ?? null,
  };
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const [opportunities, setOpportunities] = useState<Opportunity[]>([]);
  const [overrides, setOverrides] = useState<Record<string, OpportunityUpdate>>(
    {},
  );
  const [activityEvents, setActivityEvents] = useState<ActivityEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [userMap, setUserMap] = useState<Map<string, DbUser>>(new Map());
  const [companyMap, setCompanyMap] = useState<Map<string, DbCompany>>(
    new Map(),
  );
  const [deptMap, setDeptMap] = useState<Map<string, string>>(new Map());
  const [oppMap, setOppMap] = useState<Map<string, Opportunity>>(new Map());

  useEffect(() => {
    if (!user) {
      setOpportunities([]);
      setActivityEvents([]);
      setOverrides({});
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);

    async function loadData() {
      try {
        const [
          dbOpps,
          companies,
          departments,
          users,
          activity,
          allContacts,
          allSignals,
        ] = await Promise.all([
          fetchOpportunities(),
          fetchCompanies(),
          fetchDepartments(),
          fetchUsers(),
          fetchActivityLog(100),
          fetchAllContacts(),
          fetchAllSignals(),
        ]);

        if (cancelled) return;

        const cMap = new Map<string, DbCompany>();
        for (const c of companies) cMap.set(c.id, c);
        setCompanyMap(cMap);

        const dMap = new Map<string, string>();
        for (const d of departments) dMap.set(d.id, d.name);
        setDeptMap(dMap);

        const uMap = new Map<string, DbUser>();
        for (const u of users) uMap.set(u.id, u);
        setUserMap(uMap);

        console.log(
  "DEPARTMENT DETAILS:",
  JSON.stringify(
    departments.map((d) => ({
      name: d.name,
      id: d.id,
    })),
    null,
    2
  )
);

console.log(
  "SALES LEADER DETAILS:",
  JSON.stringify(
    users
      .filter((u) => u.role === "sales_leader")
      .map((u) => ({
        name: u.name,
        role: u.role,
        department_id: u.department_id,
        active: u.active,
      })),
    null,
    2
  )
);

        const contactsByCompany = new Map<string, DbContact[]>();
        for (const c of allContacts) {
          const arr = contactsByCompany.get(c.company_id) ?? [];
          arr.push(c);
          contactsByCompany.set(c.company_id, arr);
        }

        const signalsByCompany = new Map<string, DbSignal[]>();
        for (const s of allSignals) {
          const arr = signalsByCompany.get(s.company_id) ?? [];
          arr.push(s);
          signalsByCompany.set(s.company_id, arr);
        }

        const dbOppsByCompany = new Map<string, string>();
        for (const o of dbOpps) dbOppsByCompany.set(o.id, o.company_id);

        const oMap = new Map<string, Opportunity>();
        const mapped = dbOpps.map((o) => {
          const am = o.account_manager_id
            ? uMap.get(o.account_manager_id)
            : undefined;
          const opp = mapDbToOpportunity(
            o,
            cMap.get(o.company_id),
            o.department_id ? dMap.get(o.department_id) : undefined,
            am?.email,
            am?.name,
            contactsByCompany.get(o.company_id) ?? [],
            signalsByCompany.get(o.company_id) ?? [],
          );
          oMap.set(o.id, opp);
          return opp;
        });
        setOppMap(oMap);
        setOpportunities(mapped);
        setActivityEvents(
          activity.map((log) =>
            mapActivityLog(log, uMap, cMap, dMap, oMap, dbOppsByCompany),
          ),
        );
      } catch {
        if (!cancelled) {
          setOpportunities([]);
          setActivityEvents([]);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    loadData();
    return () => {
      cancelled = true;
    };
  }, [user]);

  const getOpportunity = useCallback(
    (id: string) => {
      const base = opportunities.find((o) => o.id === id);
      if (!base) return undefined;
      const override = overrides[id];
      return override ? { ...base, ...override } : base;
    },
    [opportunities, overrides],
  );

  const getOpportunities = useCallback(() => {
    return opportunities.map((o) => {
      const override = overrides[o.id];
      return override ? { ...o, ...override } : o;
    });
  }, [opportunities, overrides]);

  const updateOpportunity = useCallback(
    (id: string, updates: OpportunityUpdate) => {
      setOverrides((prev) => ({
        ...prev,
        [id]: { ...prev[id], ...updates },
      }));

      const dbUpdates: Record<string, unknown> = {};
      if (updates.status) dbUpdates.status = updates.status;
      if (updates.previousStatus !== undefined)
  dbUpdates.previous_status = updates.previousStatus;
      if (updates.lastUpdated) dbUpdates.updated_at = updates.lastUpdated;
      if (updates.department_id !== undefined)
        dbUpdates.department_id = updates.department_id;
      if (updates.accountManagerId !== undefined)
        dbUpdates.account_manager_id = updates.accountManagerId;
      if (updates.sla !== undefined)
  dbUpdates.sla = updates.sla;

      if (Object.keys(dbUpdates).length > 0) {
       supabase
  .from("opportunities")
  .update(dbUpdates)
  .eq("id", id)
  .select("id, status, previous_status")
  .then(({ data, error }) => {
    if (error) {
      console.error("Failed to update opportunity:", error.message);
    } else {
      console.log("OPPORTUNITY UPDATE RESULT:", data);
    }
  });
      }
    },
    [],
  );

  const addActivityEvent = useCallback(
    (event: ActivityEntry) => {
      setActivityEvents((prev) => [event, ...prev]);
      const dbUser =
        userMap.size > 0
          ? Array.from(userMap.values()).find((u) => u.email === user?.email)
          : undefined;
      supabase
        .from("activity_log")
        .insert({
          actor_id: dbUser?.id ?? null,
          action: event.action,
          opportunity_id: event.opportunityId || null,
          timestamp: new Date().toISOString(),
        })
        .then(({ error }) => {
          if (error)
            console.error("Failed to insert activity log:", error.message);
        });
    },
    [userMap, user],
  );

const getAccountManagerName = useCallback(
  (idOrEmail: string | null): string | null => {
    if (!idOrEmail) return null;

    const u = Array.from(userMap.values()).find(
      (u) => u.id === idOrEmail || u.email === idOrEmail
    );

    return u?.name ?? null;
  },
  [userMap],
);

  const getDeptLeaderName = useCallback(
    (departmentName: string): string | null => {
      const deptId = Array.from(deptMap.entries()).find(
        ([, name]) => name === departmentName,
      )?.[0];
      if (!deptId) return null;
      const leader = Array.from(userMap.values()).find(
        (u) => u.role === "sales_leader" && u.department_id === deptId,
      );
      return leader?.name ?? null;
    },
    [userMap, deptMap],
  );

  const getDepartmentNames = useCallback((): { id: string; name: string }[] => {
    return Array.from(deptMap.entries()).map(([id, name]) => ({ id, name }));
  }, [deptMap]);

  const getAccountManagersInDept = useCallback(
    (departmentName: string): { id: string; email: string; name: string }[] => {
      let deptId = Array.from(deptMap.entries()).find(
        ([id, name]) => name === departmentName || id === departmentName,
      )?.[0];

      if (!deptId) deptId = departmentName; // fallback to using the provided name as ID

      return Array.from(userMap.values())
        .filter(
          (u) => u.role === "account_manager" && u.department_id === deptId,
        )
        .map((u) => ({ id: u.id, email: u.email, name: u.name }));
    },
    [userMap, deptMap],
  );

  const getAccountManagerOptions = useCallback((): {
    email: string;
    name: string;
  }[] => {
    return Array.from(userMap.values())
      .filter((u) => u.role === "account_manager")
      .map((u) => ({ email: u.email, name: u.name }));
  }, [userMap]);

  return (
    <StoreContext.Provider
      value={{
        getOpportunity,
        getOpportunities,
        updateOpportunity,
        activityEvents,
        addActivityEvent,
        loading,
        getAccountManagerName,
        getDeptLeaderName,
        getDepartmentNames,
        getAccountManagersInDept,
        getAccountManagerOptions,
      }}
    >
      {children}
    </StoreContext.Provider>
  );
}

export function useStore() {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error("useStore must be used within StoreProvider");
  return ctx;
}
