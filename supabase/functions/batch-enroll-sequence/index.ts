import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { Resend } from "npm:resend@^2.0.0";
import { tagEmailPayload } from "../_shared/utm.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const APP_URL = "https://kit-clone-dashboard.lovable.app";

const EMAIL_HEADER = `
<table cellpadding="0" cellspacing="0" border="0" style="font-family: Arial, Helvetica, sans-serif; max-width: 540px; margin-bottom: 16px;">
  <tr>
    <td style="vertical-align: middle; padding-right: 8px;">
      <img src="${APP_URL}/assets/aplgo-logo.png" alt="APLGO" height="24" style="display: block; height: 24px; width: auto;" />
    </td>
    <td style="vertical-align: middle;">
      <p style="margin: 0; font-size: 10px; font-weight: 500; color: #777; line-height: 1.3; letter-spacing: 0.2px;">Accredited Distributors<br/>of APLGO</p>
    </td>
  </tr>
</table>`;

const EMAIL_SIGNATURE = `
<table cellpadding="0" cellspacing="0" border="0" style="border-top:2px solid #2563eb;padding-top:14px;margin-top:24px;max-width:540px">
  <tr>
    <td style="vertical-align:top;padding-right:18px">
      <img src="https://getwellafrica.com/images/logo.png" alt="Get Well Africa" width="110" style="display:block;width:110px;height:auto">
    </td>
    <td style="vertical-align:top;font-family:Arial,sans-serif;font-size:14px;line-height:1.55">
      <strong style="font-size:20px;color:#202124">Vanto Vanto</strong><br>
      <span style="color:#1744a0;font-weight:bold">Founder &amp; Independent Sponsor | Get Well Africa</span><br>
      Accredited Distributor of APLGO<br><br>
      WhatsApp: <a href="https://wa.me/27790831530">+27 79 083 1530</a><br>
      <a href="https://getwellafrica.com">getwellafrica.com</a><br>
      <a href="https://getwellafrica.com/shop">Shop online</a>
    </td>
  </tr>
</table>`;

function throttle(ms = 700): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function sendWithRetry(resend: any, payload: any, maxRetries = 3): Promise<boolean> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      await resend.emails.send(tagEmailPayload(payload, "automation", "sequence"));
      return true;
    } catch (e: any) {
      const is429 = e?.statusCode === 429 || e?.message?.includes("429");
      if (is429 && attempt < maxRetries) {
        const delay = Math.pow(2, attempt + 1) * 1000;
        console.log(`Rate limited, retrying in ${delay}ms (attempt ${attempt + 1})`);
        await new Promise((r) => setTimeout(r, delay));
      } else {
        throw e;
      }
    }
  }
  return false;
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const adminClient = createClient(supabaseUrl, serviceRoleKey);

    const { sequence_id, tag_name } = await req.json();

    if (!sequence_id || !tag_name) {
      return new Response(JSON.stringify({ error: "sequence_id and tag_name required" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Fetch the sequence
    const { data: seq, error: seqErr } = await adminClient
      .from("email_sequences")
      .select("id, steps")
      .eq("id", sequence_id)
      .eq("status", "active")
      .maybeSingle();

    if (seqErr || !seq) {
      return new Response(JSON.stringify({ error: "Sequence not found or inactive" }), {
        status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const steps = seq.steps as any[];

    // Use RPC/SQL to get subscribers with this tag (avoids nested .in() 1000 row limit)
    const { data: subscribers, error: subErr } = await adminClient.rpc('get_segment_prospects', {
      segment_filters: {
        match: 'all',
        groups: [{
          match: 'all',
          type: 'include',
          conditions: [
            { field: 'tag', operator: 'has', value: tag_name },
            { field: 'unsubscribed', operator: 'equals', value: 'false' }
          ]
        }]
      }
    });

    if (subErr || !subscribers || subscribers.length === 0) {
      return new Response(JSON.stringify({ error: "No subscribers found", details: subErr?.message }), {
        status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    console.log(`Found ${subscribers.length} subscribers with tag "${tag_name}"`);

    // Check who is already enrolled — use pagination to get all
    const enrolledEmails = new Set<string>();
    let offset = 0;
    const pageSize = 1000;
    while (true) {
      const { data: batch } = await adminClient
        .from("automation_queue")
        .select("email")
        .eq("automation_id", sequence_id)
        .range(offset, offset + pageSize - 1);
      if (!batch || batch.length === 0) break;
      batch.forEach(e => enrolledEmails.add(e.email));
      if (batch.length < pageSize) break;
      offset += pageSize;
    }

    const newSubscribers = subscribers.filter((s: any) => !enrolledEmails.has(s.email));

    if (newSubscribers.length === 0) {
      return new Response(JSON.stringify({ message: "All subscribers already enrolled", total: subscribers.length }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    console.log(`${newSubscribers.length} new subscribers to enroll (${enrolledEmails.size} already enrolled)`);

    const resendKey = Deno.env.get("RESEND_API_KEY");
    const resend = resendKey ? new Resend(resendKey) : null;

    let sent = 0;
    let failed = 0;
    let queued = 0;

    // Queue ALL steps (including first email) — cron job will send them
    // This avoids timeouts when enrolling hundreds of subscribers
    const BATCH_SIZE = 100;

    for (let batchStart = 0; batchStart < newSubscribers.length; batchStart += BATCH_SIZE) {
      const batch = newSubscribers.slice(batchStart, batchStart + BATCH_SIZE);
      const queueRows: any[] = [];

      for (const sub of batch) {
        const firstName = sub.first_name || "there";
        let cumulativeDelayHours = 0;

        try {
          const tagName = `Sequence:${sequence_id}`;
          const { data: tag } = await adminClient
            .from("tags")
            .upsert({ name: tagName }, { onConflict: "name" })
            .select("id")
            .single();
          if (sub.id && tag?.id) {
            await adminClient
              .from("prospect_tags")
              .upsert({ prospect_id: sub.id, tag_id: tag.id }, { onConflict: "prospect_id,tag_id" });
          }
        } catch (tagErr) {
          console.error("Batch sequence tag sync failed:", tagErr);
        }

        for (let i = 0; i < steps.length; i++) {
          const step = steps[i];

          if (step.type === "wait") {
            cumulativeDelayHours += step.duration_hours || 0;
            continue;
          }

          if (step.type === "send_email") {
            const sendAt = new Date(Date.now() + cumulativeDelayHours * 60 * 60 * 1000).toISOString();
            queueRows.push({
              automation_id: sequence_id,
              email: sub.email,
              first_name: firstName,
              step_index: i,
              step_data: step,
              send_at: sendAt,
              status: "pending",
            });
          }
        }
      }

      // Bulk insert in chunks of 500
      if (queueRows.length > 0) {
        for (let ci = 0; ci < queueRows.length; ci += 500) {
          const chunk = queueRows.slice(ci, ci + 500);
          const { error: insertErr } = await adminClient.from("automation_queue").insert(chunk);
          if (insertErr) {
            console.error(`Queue insert error:`, insertErr);
          } else {
            queued += chunk.length;
          }
        }
      }

      console.log(`Batch ${Math.floor(batchStart / BATCH_SIZE) + 1}: ${queued} queued so far`);
    }

    console.log(`Batch enroll complete: ${sent} sent, ${failed} failed, ${queued} queued for ${newSubscribers.length} subscribers`);

    return new Response(
      JSON.stringify({ success: true, enrolled: newSubscribers.length, sent, failed, queued }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (err: any) {
    console.error("batch-enroll-sequence error:", err);
    return new Response(JSON.stringify({ error: "An error occurred", details: err?.message }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});