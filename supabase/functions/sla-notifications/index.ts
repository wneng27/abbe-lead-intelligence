
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

type SlaStageData = {
  assignedAt: string | null;
  deadline: string | null;
  completedAt: string | null;
};

type SlaWorkflowData = {
  department?: SlaStageData;
  review?: SlaStageData;
};

type Opportunity = {
  id: string;
  company_id: string;
  department_id: string | null;
  account_manager_id: string | null;
  sla: SlaWorkflowData | null;
};

type User = {
  id: string;
  role: string;
  department_id: string | null;
  active: boolean;
};

type Company = {
  id: string;
  company_name: string;
};

type Threshold = "8h" | "4h" | "1h" | "breached";

const HOUR = 60 * 60 * 1000;

function getDueThreshold(deadline: string): Threshold | null {
  const remaining = new Date(deadline).getTime() - Date.now();

  if (!Number.isFinite(remaining)) return null;

  if (remaining <= 0) return "breached";
  if (remaining <= HOUR) return "1h";
  if (remaining <= 4 * HOUR) return "4h";
  if (remaining <= 8 * HOUR) return "8h";

  return null;
}

function getNotificationContent(
  stage: "department" | "review",
  threshold: Threshold,
  company: string,
) {
  const stageName =
    stage === "department"
      ? "Department Assignment"
      : "Account Manager Review";

  const title =
    threshold === "breached"
      ? `SLA Breached: ${stageName}`
      : `SLA Reminder: ${stageName}`;

  const message =
    threshold === "breached"
      ? `${company}'s ${stageName.toLowerCase()} SLA deadline has passed. Please take action.`
      : `${company}'s ${stageName.toLowerCase()} SLA has ${threshold} remaining. Please take action.`;

  return { title, message };
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return new Response(
      JSON.stringify({ error: "Method not allowed" }),
      {
        status: 405,
        headers: { "Content-Type": "application/json" },
      },
    );
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

   if (!supabaseUrl || !serviceRoleKey) {
  throw new Error("Missing Supabase environment variables.");
}

const authorization = req.headers.get("Authorization");

if (authorization !== `Bearer ${serviceRoleKey}`) {
  return new Response(
    JSON.stringify({ error: "Unauthorized" }),
    {
      status: 401,
      headers: { "Content-Type": "application/json" },
    },
  );
}
    const supabase = createClient(
      supabaseUrl,
      serviceRoleKey,
      {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
        },
      },
    );

    // 1. Fetch opportunities with SLA data.
    const { data: opportunitiesData, error: opportunitiesError } =
      await supabase
        .from("opportunities")
        .select(
          "id, company_id, department_id, account_manager_id, sla",
        )
        .not("sla", "is", null);

    if (opportunitiesError) throw opportunitiesError;

    const opportunities =
      (opportunitiesData ?? []) as Opportunity[];

    if (opportunities.length === 0) {
      return new Response(
        JSON.stringify({
          success: true,
          message: "No opportunities with SLA data.",
          notificationsCreated: 0,
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    }

    // 2. Fetch active Sales Leaders and Account Managers.
    const { data: usersData, error: usersError } = await supabase
      .from("users")
      .select("id, role, department_id, active")
      .eq("active", true)
      .in("role", ["sales_leader", "account_manager"]);

    if (usersError) throw usersError;

    const users = (usersData ?? []) as User[];

    // 3. Fetch company names.
    const companyIds = [
      ...new Set(
        opportunities
          .map((opp) => opp.company_id)
          .filter(Boolean),
      ),
    ];

    const { data: companiesData, error: companiesError } =
      await supabase
        .from("companies")
        .select("id, company_name")
        .in("id", companyIds);

    if (companiesError) throw companiesError;

    const companies = (companiesData ?? []) as Company[];

    const companyMap = new Map(
      companies.map((company) => [
        company.id,
        company.company_name,
      ]),
    );

    let notificationsCreated = 0;
    let duplicateEvents = 0;
    let skipped = 0;

    // 4. Process each opportunity and its two SLA stages.
    for (const opportunity of opportunities) {
      const company =
        companyMap.get(opportunity.company_id) ?? "Unknown Company";

      const stages = [
        {
          name: "department" as const,
          data: opportunity.sla?.department,
        },
        {
          name: "review" as const,
          data: opportunity.sla?.review,
        },
      ];

      for (const stage of stages) {
        const sla = stage.data;

        if (
          !sla ||
          !sla.assignedAt ||
          !sla.deadline ||
          sla.completedAt
        ) {
          skipped++;
          continue;
        }

        const threshold = getDueThreshold(sla.deadline);

        if (!threshold) {
          continue;
        }

        
// 5. Determine the correct notification recipients.
let recipients: User[] = [];

if (stage.name === "department") {
  if (!opportunity.department_id) continue;

  recipients = users.filter(
    (user) =>
      user.role === "sales_leader" &&
      user.department_id === opportunity.department_id,
  );
} else {
  if (!opportunity.account_manager_id) continue;

  // Always notify the assigned Account Manager.
  recipients = users.filter(
    (user) =>
      user.role === "account_manager" &&
      user.id === opportunity.account_manager_id,
  );

  // If the review SLA is breached, also notify the department's Sales Leader.
  if (
    threshold === "breached" &&
    opportunity.department_id
  ) {
    const salesLeaders = users.filter(
      (user) =>
        user.role === "sales_leader" &&
        user.department_id === opportunity.department_id,
    );

    recipients = [...recipients, ...salesLeaders];
  }
}


        // 6. Create a notification for each recipient.
        for (const recipient of recipients) {
          const content = getNotificationContent(
            stage.name,
            threshold,
            company,
          );

          const { data, error } = await supabase.rpc(
            "li_emit_sla_notification",
            {
              p_opportunity_id: opportunity.id,
              p_stage: stage.name,
              p_reminder_threshold: threshold,
              p_sla_assigned_at: sla.assignedAt,
              p_deadline_at: sla.deadline,
              p_recipient_id: recipient.id,
              p_title: content.title,
              p_message: content.message,
              p_company: company,
            },
          );

          if (error) throw error;

          if (data === true) {
            notificationsCreated++;
          } else {
            duplicateEvents++;
          }
        }
      }
    }

    return new Response(
      JSON.stringify({
        success: true,
        opportunitiesChecked: opportunities.length,
        notificationsCreated,
        duplicateEvents,
        skipped,
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  } catch (error) {
    console.error("SLA notification error:", error);

    return new Response(
      JSON.stringify({
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Unknown error",
      }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" },
      },
    );
  }
});
