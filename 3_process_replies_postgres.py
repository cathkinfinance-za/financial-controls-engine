import os
import re
import imaplib
import email
import email.utils
from email.header import decode_header
import datetime
import json
import psycopg2
from psycopg2.extras import RealDictCursor
from google import genai


def log(msg, level="INFO"):
    timestamp = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{timestamp}] [{level}] {msg}")


def to_utc_datetime(value, fallback=None):
    """Normalize a datetime object, ISO string, or fallback into a timezone-aware UTC datetime."""
    if fallback is None:
        fallback = datetime.datetime.now(datetime.timezone.utc)

    if isinstance(value, datetime.datetime):
        dt = value
    elif isinstance(value, str) and value.strip():
        try:
            dt = datetime.datetime.fromisoformat(value.strip())
        except ValueError:
            return fallback
    else:
        return fallback

    if dt.tzinfo is None or dt.tzinfo.utcoffset(dt) is None:
        return dt.replace(tzinfo=datetime.timezone.utc)
    return dt.astimezone(datetime.timezone.utc)


def parse_email_timestamp_utc(msg):
    """Parse the email Date header into a timezone-aware UTC datetime."""
    raw_date = msg.get("Date")
    if raw_date:
        parsed_tuple = email.utils.parsedate_tz(raw_date)
        if parsed_tuple is not None:
            epoch_ts = email.utils.mktime_tz(parsed_tuple)
            return datetime.datetime.fromtimestamp(epoch_ts, tz=datetime.timezone.utc)
    return datetime.datetime.now(datetime.timezone.utc)


def get_db_connection():
    return psycopg2.connect(
        os.getenv("DATABASE_URL"),
        cursor_factory=RealDictCursor
    )


def ensure_audit_log_table(conn):
    with conn.cursor() as cursor:
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS workflow_control_log (
                id SERIAL PRIMARY KEY,
                timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                po_number VARCHAR(100),
                action_type VARCHAR(100),
                actor_email VARCHAR(255),
                actor_operator VARCHAR(255),
                system_notes TEXT
            );
        """)
        conn.commit()


def resolve_po_number(cursor, po_id):
    """Look up the canonical po_number for a numeric po_id from po_log_with_status, falling back to PO-ID-<id>."""
    fallback = f"PO-ID-{po_id}"
    try:
        cursor.execute(
            "SELECT po_number FROM po_log_with_status WHERE id = %s LIMIT 1;",
            (int(po_id),)
        )
        row = cursor.fetchone()
        if row and row.get("po_number"):
            return str(row["po_number"]).strip()
    except Exception as e:
        log(f"Could not resolve po_number for PO-ID {po_id}: {e}", "WARNING")
    return fallback


def is_already_processed(cursor, po_identifiers, actor_email, email_ts_utc, message_id=""):
    """
    Prevent duplicate processing of the same email/thread message across runs.
    Checks matching Message-ID in system_notes or matching PO identifier(s) + actor + timestamp.
    """
    if isinstance(po_identifiers, str):
        po_identifiers = [po_identifiers]
    po_identifiers = [p for p in dict.fromkeys(po_identifiers) if p]

    if message_id:
        cursor.execute("""
            SELECT 1 FROM workflow_control_log
            WHERE po_number = ANY(%s)
              AND system_notes LIKE %s
            LIMIT 1;
        """, (po_identifiers, f"%[msg_id:{message_id}]%"))
        if cursor.fetchone():
            return True

    cursor.execute("""
        SELECT 1 FROM workflow_control_log
        WHERE po_number = ANY(%s)
          AND LOWER(COALESCE(actor_email, '')) = LOWER(%s)
          AND ABS(EXTRACT(EPOCH FROM (timestamp - %s))) < 5
        LIMIT 1;
    """, (po_identifiers, actor_email or "", email_ts_utc))
    return cursor.fetchone() is not None


def write_control_log(conn, po_number, action_type, actor_email, notes, timestamp=None, message_id=""):
    try:
        ts_utc = to_utc_datetime(timestamp)
        tag = f" [msg_id:{message_id}]" if message_id and f"[msg_id:{message_id}]" not in (notes or "") else ""
        full_notes = f"{notes or ''}{tag}".strip()
        with conn.cursor() as cursor:
            cursor.execute("""
                INSERT INTO workflow_control_log (po_number, action_type, actor_email, system_notes, timestamp)
                VALUES (%s, %s, %s, %s, %s);
            """, (po_number, action_type, actor_email, full_notes, ts_utc))
            conn.commit()
        log(f"Control log recorded in DB for PO '{po_number}'.")
    except Exception as e:
        log(f"Failed to write control log: {e}", "WARNING")


def extract_po_id(subject, body):
    text_to_search = f"{subject or ''} {body or ''}"
    match = re.search(r"PO-ID:\s*(\d+)", text_to_search, re.IGNORECASE)
    return int(match.group(1)) if match else None


def get_matrix_rule_for_po(cursor, expense_type, is_budgeted, estimated_cost):
    """
    Dynamically queries the approval_matrix table for the given PO parameters
    to retrieve min_responses_required and response_time_limit_days.
    """
    if expense_type == 'Emergency':
        cat_filter = '%Emergency%'
    elif is_budgeted == 'No':
        cat_filter = '%Unbudgeted%'
    elif expense_type == 'Service Contract':
        cat_filter = '%Service Provider Contracts%'
    elif expense_type == 'Capital':
        cat_filter = '%Capital Expenditure%'
    else:
        cat_filter = '%Operational%'

    cursor.execute("""
        SELECT * FROM approval_matrix
        WHERE matrix_category ILIKE %s
          AND min_value <= %s
          AND (max_value >= %s OR max_value IS NULL)
        ORDER BY min_value DESC
        LIMIT 1;
    """, (cat_filter, estimated_cost, estimated_cost))
    row = cursor.fetchone()

    if not row:
        cursor.execute("""
            SELECT * FROM approval_matrix
            WHERE min_value <= %s
              AND (max_value >= %s OR max_value IS NULL)
            ORDER BY min_value DESC
            LIMIT 1;
        """, (estimated_cost, estimated_cost))
        row = cursor.fetchone()

    return dict(row) if row else {"min_responses_required": 1, "response_time_limit_days": 7}


def get_system_prompt_from_db(conn, process_name="Email Reply Classification"):
    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT prompt_template, selected_model, is_active
                FROM system_prompts
                WHERE process = %s;
                """,
                (process_name,)
            )
            row = cur.fetchone()
            if row:
                return {
                    "template": row['prompt_template'],
                    "model": row['selected_model'] or 'gemini-3.5-flash',
                    "is_active": row['is_active']
                }
    except Exception as e:
        log(f"Error fetching prompt from system_prompts: {e}", "WARNING")

    return {
        "template": "Sender: {sender_email}\nSubject: {subject}\nBody: {body}\nClassify as APPROVE, REJECT, RECOMMEND_APPROVE, RECOMMEND_REJECT, or NEUTRAL as JSON.",
        "model": "gemini-3.5-flash",
        "is_active": True
    }


def classify_reply_with_gemini(conn, sender_email, subject, body):
    prompt_config = get_system_prompt_from_db(conn, process_name="Email Reply Classification")

    if not prompt_config["is_active"]:
        log("Email Reply Classification prompt is disabled in system_prompts. Defaulting to NEUTRAL.", "WARNING")
        return {"classification": "NEUTRAL", "summary_notes": "Prompt disabled in system configuration."}

    template = prompt_config["template"]
    model_name = prompt_config["model"] or "gemini-3.5-flash"

    prompt = (
        template.replace("{sender_email}", sender_email)
        .replace("{subject}", subject or "")
        .replace("{body}", body or "")
    )

    api_key = os.getenv("GEMINI_API_KEY")
    if not api_key:
        log("GEMINI_API_KEY environment variable is missing.", "ERROR")
        return {"classification": "NEUTRAL", "summary_notes": "API key missing."}

    try:
        client = genai.Client(api_key=api_key)
        response = client.models.generate_content(
            model=model_name,
            contents=prompt,
        )

        cleaned_text = response.text.replace("```json", "").replace("```", "").strip()
        result = json.loads(cleaned_text)
        return result
    except Exception as e:
        log(f"Gemini SDK classification error: {e}", "WARNING")
        return {"classification": "NEUTRAL", "summary_notes": "Failed to parse via Gemini fallback."}


def decode_body_text(msg):
    """Extract plain text body cleanly from single-part or multipart emails."""
    if msg.is_multipart():
        for part in msg.walk():
            content_type = part.get_content_type()
            disposition = str(part.get("Content-Disposition") or "")
            if content_type == "text/plain" and "attachment" not in disposition.lower():
                charset = part.get_content_charset() or "utf-8"
                payload = part.get_payload(decode=True)
                if isinstance(payload, bytes):
                    return payload.decode(charset, errors="replace")
    else:
        charset = msg.get_content_charset() or "utf-8"
        payload = msg.get_payload(decode=True)
        if isinstance(payload, bytes):
            return payload.decode(charset, errors="replace")
    return ""


def extract_top_reply(body):
    top_reply = (body or "").strip()
    reply_splitters = ["-----Original Message-----", "From:", "On ", "Am ", "Le ", "wrote:"]
    for splitter in reply_splitters:
        if splitter in top_reply:
            top_reply = top_reply.split(splitter)[0]

    clean_lines = []
    for line in top_reply.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith(">"):
            continue
        clean_lines.append(stripped)
    return "\n".join(clean_lines).strip()


def mark_emails_as_seen(mail, imap_ids):
    """Mark successfully committed IMAP message IDs as \\Seen."""
    if not mail or not imap_ids:
        return
    seen_ids = set()
    for e_id in imap_ids:
        if not e_id:
            continue
        key = e_id if isinstance(e_id, bytes) else str(e_id).encode("utf-8")
        if key in seen_ids:
            continue
        seen_ids.add(key)
        try:
            mail.store(key, "+FLAGS", "\\Seen")
        except Exception as exc:
            log(f"Could not mark IMAP ID {key!r} as \\Seen: {exc}", "WARNING")


def _quote_imap_term(value):
    escaped = str(value).replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def build_imap_search_criteria(search_criteria="ALL", target_po_id=None):
    """
    Build an IMAP SEARCH criteria string. When target_po_id is provided, narrows
    the IMAP query to messages containing the PO-ID token so unrelated emails
    (and Gemini API calls) are skipped immediately.
    """
    base_criteria = (search_criteria or "ALL").strip() or "ALL"
    if target_po_id is None or str(target_po_id).strip() == "":
        return base_criteria

    po_id_str = str(int(target_po_id))
    po_token = f"PO-ID: {po_id_str}"
    quoted_token = _quote_imap_term(po_token)

    # IMAP SEARCH does not support nested OR inside arbitrary parenthesized groups easily,
    # so searching TEXT/BODY/SUBJECT for the PO-ID token and verifying via extract_po_id()
    # works reliably across Gmail IMAP and standard IMAP servers.
    if base_criteria.upper() == "ALL":
        return f'TEXT {quoted_token}'
    return f'({base_criteria}) TEXT {quoted_token}'


def fetch_approval_replies(conn, mail, search_criteria="ALL", max_messages=50, target_po_id=None):
    """
    Fetch approval reply messages without marking them as \\Seen during fetch.
    Returns:
      recommendations_approval, recommendations_rejection, final_approvals, final_rejections, candidate_imap_ids
    """
    recommendations_approval = []
    recommendations_rejection = []
    final_approvals = []
    final_rejections = []
    candidate_imap_ids = []

    effective_criteria = build_imap_search_criteria(search_criteria, target_po_id=target_po_id)
    status, messages = mail.search(None, effective_criteria)
    if status != "OK" or not messages or messages == [b""]:
        log(f"No matching approval emails found in inbox for criteria '{effective_criteria}'.")
        return [], [], [], [], []

    raw_data = messages[0]
    email_ids = raw_data.split() if isinstance(raw_data, bytes) else str(raw_data).split()
    latest_email_ids = email_ids[-max_messages:]
    log(f"Scanning latest {len(latest_email_ids)} workflow email(s) matching '{effective_criteria}'...")

    for e_id in latest_email_ids:
        res, msg_data = mail.fetch(e_id, "(RFC822)")
        if res != "OK" or not msg_data:
            continue

        for response_part in msg_data:
            if not (isinstance(response_part, tuple) and len(response_part) > 1):
                continue
            raw_bytes = response_part[1]
            if not isinstance(raw_bytes, bytes):
                continue

            msg = email.message_from_bytes(raw_bytes)
            email_timestamp = parse_email_timestamp_utc(msg)
            message_id = (msg.get("Message-ID") or "").strip()

            subject_header = msg.get("Subject", "")
            decoded_subject = ""
            if subject_header:
                for text, encoding in decode_header(subject_header):
                    if isinstance(text, bytes):
                        decoded_subject += text.decode(encoding if encoding else "utf-8", errors="replace")
                    else:
                        decoded_subject += str(text)

            body = decode_body_text(msg)
            po_id = extract_po_id(decoded_subject, body)
            log(f"Inspecting Subject: '{decoded_subject}' | Extracted PO-ID: {po_id}")
            if not po_id:
                continue
            if target_po_id is not None and int(po_id) != int(target_po_id):
                continue

            candidate_imap_ids.append(e_id)

            sender_raw = str(msg.get("From", "")).lower()
            sender_match = re.search(r"<([^>]+)>", sender_raw)
            sender_clean = sender_match.group(1).strip() if sender_match else sender_raw.strip()

            fallback_po_label = f"PO-ID-{po_id}"
            with conn.cursor() as lookup_cursor:
                resolved_po_number = resolve_po_number(lookup_cursor, po_id)
                if is_already_processed(
                    lookup_cursor,
                    [resolved_po_number, fallback_po_label],
                    sender_clean,
                    email_timestamp,
                    message_id
                ):
                    log(f"Skipping already-logged reply for {resolved_po_number} from {sender_clean} ({email_timestamp.isoformat()}).")
                    continue

            clean_reply_notes = extract_top_reply(body)
            ai_decision = classify_reply_with_gemini(conn, sender_clean, decoded_subject, clean_reply_notes)
            intent = ai_decision.get("classification")
            voter_email = (ai_decision.get("voter_email") or sender_clean).strip().lower()
            parsed_notes = ai_decision.get("summary_notes") or clean_reply_notes

            payload_meta = {
                "po_id": po_id,
                "sender": sender_clean,
                "voter": voter_email or sender_clean,
                "notes": parsed_notes,
                "timestamp": email_timestamp,
                "message_id": message_id,
                "imap_id": e_id,
            }

            with conn.cursor() as perm_cursor:
                auth_check = verify_approver_authority(perm_cursor, payload_meta["voter"], "Approval Authority")
                finance_check = verify_approver_authority(perm_cursor, payload_meta["voter"], "Finance Review")

            if not auth_check["authorized"] and finance_check["authorized"]:
                if intent in ["APPROVE", "RECOMMEND_APPROVE"]:
                    recommendations_approval.append(payload_meta)
                    log(f"Reassigned approval from Finance Reviewer {payload_meta['voter']} to FINANCE RECOMMENDATION.")
                elif intent in ["REJECT", "RECOMMEND_REJECT"]:
                    recommendations_rejection.append(payload_meta)
                    log(f"Reassigned rejection from Finance Reviewer {payload_meta['voter']} to FINANCE REJECTION.")
                else:
                    write_control_log(
                        conn, resolved_po_number, "Informational Reply", sender_clean,
                        parsed_notes, email_timestamp, message_id=message_id
                    )
                    log(f"Email from Finance Reviewer {sender_clean} classified as NEUTRAL.")

            elif auth_check["authorized"]:
                if intent in ["APPROVE", "RECOMMEND_APPROVE"]:
                    final_approvals.append(payload_meta)
                elif intent in ["REJECT", "RECOMMEND_REJECT"]:
                    final_rejections.append(payload_meta)
                else:
                    write_control_log(
                        conn, resolved_po_number, "Informational Reply", sender_clean,
                        parsed_notes, email_timestamp, message_id=message_id
                    )
                    log(f"Email from Director {payload_meta['voter']} classified as NEUTRAL.")
            else:
                write_control_log(
                    conn, resolved_po_number, "Unauthorized Action Blocked", sender_clean,
                    "Sender lacks recognized approval or review authority.", email_timestamp, message_id=message_id
                )
                log(f"Unauthorized sender blocked: {sender_clean}", "WARNING")

    return recommendations_approval, recommendations_rejection, final_approvals, final_rejections, candidate_imap_ids


def verify_approver_authority(cursor, sender_email, required_permission):
    cursor.execute(
        """
        SELECT approval_permission
        FROM approvers
        WHERE (LOWER(email) = LOWER(%s) OR LOWER(temp_email) = LOWER(%s))
          AND active = 'YES';
        """,
        (sender_email, sender_email)
    )
    row = cursor.fetchone()
    if not row:
        return {"authorized": False, "is_chair": False, "permission": None}

    user_permission = row.get('approval_permission') or ''
    is_chair = 'Chair' in user_permission

    if required_permission == 'Approval Authority':
        authorized = ('Approval Authority' in user_permission or is_chair)
    elif required_permission == 'Finance Review':
        authorized = ('Finance Review' in user_permission or 'Approval Authority' in user_permission or is_chair)
    else:
        authorized = False

    return {"authorized": authorized, "is_chair": is_chair, "permission": user_permission}


def evaluate_vote_outcome(cursor, record, po_number, now_utc):
    cursor.execute("""
        SELECT actor_email, action_type
        FROM workflow_control_log
        WHERE po_number = %s AND action_type IN ('Inbound Approval', 'Board Approval', 'Inbound Rejection');
    """, (po_number,))
    all_votes = cursor.fetchall()

    latest_votes = {}
    for vote in all_votes:
        if vote.get('actor_email'):
            latest_votes[vote['actor_email'].lower()] = vote['action_type']

    approved_emails = [addr for addr, action in latest_votes.items() if action in ('Inbound Approval', 'Board Approval')]
    rejected_emails = [addr for addr, action in latest_votes.items() if action == 'Inbound Rejection']

    chair_approved = False
    if approved_emails:
        cursor.execute("""
            SELECT count(*) AS chair_count
            FROM approvers
            WHERE LOWER(email) = ANY(%s)
              AND approval_permission LIKE '%%Chair%%';
        """, (approved_emails,))
        chair_row = cursor.fetchone() or {}
        chair_approved = (chair_row.get('chair_count', 0) > 0)

    matrix_rule = get_matrix_rule_for_po(
        cursor,
        record.get('expense_type'),
        record.get('is_budgeted'),
        float(record.get('estimated_cost', 0) or 0)
    )
    min_responses = int(matrix_rule.get('min_responses_required') or 1)
    time_limit_days = int(matrix_rule.get('response_time_limit_days') or 7)

    chair_requested_raw = record.get('chair_requested_at')
    time_elapsed = False
    if chair_requested_raw:
        chair_requested_utc = to_utc_datetime(chair_requested_raw, fallback=now_utc)
        deadline_utc = chair_requested_utc + datetime.timedelta(days=time_limit_days)
        time_elapsed = now_utc > deadline_utc

    requires_chair = bool(record.get('requires_chair_approval', False))
    current_approvals = len(approved_emails)
    current_rejections = len(rejected_emails)
    chair_status_text = "Approved" if chair_approved else "Pending"

    if current_rejections > 0 and current_approvals < min_responses:
        new_status = 'Rejected'
        detailed_status = f"REJECTED (Approvals: {current_approvals}/{min_responses}, Rejections: {current_rejections}; Chair: {chair_status_text})"
    elif current_approvals >= min_responses and (not requires_chair or chair_approved):
        new_status = 'Approved'
        detailed_status = f"APPROVED (Quorum Met: {current_approvals}/{min_responses}; Chair: {chair_status_text})"
    elif time_elapsed and current_approvals < min_responses:
        new_status = 'Expired'
        detailed_status = f"EXPIRED (Time Limit of {time_limit_days} days elapsed. Quorum unmet: {current_approvals}/{min_responses})"
    else:
        new_status = 'Partially Approved'
        detailed_status = f"PENDING APPROVAL (Approvals: {current_approvals}/{min_responses}, Time Limit: {time_limit_days}d; Chair: {chair_status_text})"

    return new_status, detailed_status


def process_replies(search_criteria="ALL", target_po_id=None):
    log("Starting Inbox Reply Processor...")
    imap_server = os.getenv("IMAP_SERVER", "imap.gmail.com")
    email_account = os.getenv("SENDER_EMAIL")
    email_password = os.getenv("SENDER_PASSWORD")

    if not email_account or not email_password:
        log("SENDER_EMAIL or SENDER_PASSWORD missing.", "ERROR")
        return

    conn = None
    mail = None

    try:
        conn = get_db_connection()
        ensure_audit_log_table(conn)

        log(f"Connecting to IMAP inbox at {imap_server}...")
        mail = imaplib.IMAP4_SSL(imap_server, 993)
        mail.login(email_account, email_password)
        mail.select("inbox")

        (
            recommendations_approval,
            recommendations_rejection,
            final_approvals,
            final_rejections,
            candidate_imap_ids,
        ) = fetch_approval_replies(
            conn,
            mail,
            search_criteria=search_criteria,
            target_po_id=target_po_id,
        )

        if not any([recommendations_approval, recommendations_rejection, final_approvals, final_rejections]):
            log("No actionable email replies detected. Processing complete.")
            return

        all_po_ids = list({
            item["po_id"]
            for item in (
                recommendations_approval
                + recommendations_rejection
                + final_approvals
                + final_rejections
            )
        })
        log(f"Found replies for PO IDs: {all_po_ids}")

        now_utc = datetime.datetime.now(datetime.timezone.utc)
        committed_imap_ids = []

        with conn.cursor() as cursor:
            cursor.execute(
                "SELECT * FROM po_log_with_status WHERE id = ANY(%s);",
                (all_po_ids,)
            )
            records = cursor.fetchall()
            po_id_map = {row['id']: row for row in records if row.get('id')}

            # 1. PROCESS FINANCE REVIEW RECOMMENDATIONS
            for meta in recommendations_approval:
                po_id = int(meta["po_id"])
                record = po_id_map.get(po_id)
                if record:
                    cursor.execute("""
                        UPDATE po_log
                        SET submission_status = CASE
                                WHEN submission_status = 'Finance Review' THEN 'Finance Recommended'
                                ELSE submission_status
                            END
                        WHERE id = %s;
                    """, (record['id'],))
                    conn.commit()

                    notes = meta.get("notes") or "Finance Committee recommended for approval."
                    voter = meta.get("voter") or meta.get("sender")
                    email_ts = to_utc_datetime(meta.get("timestamp"), fallback=now_utc)
                    msg_id = meta.get("message_id", "")

                    write_control_log(conn, record['po_number'], "Finance Review - Approval", voter, notes, email_ts, message_id=msg_id)
                    if meta.get("imap_id") is not None:
                        committed_imap_ids.append(meta["imap_id"])
                    log(f"PO '{record['po_number']}' recorded as Finance Review - Approval by {voter}.")

            for meta in recommendations_rejection:
                po_id = int(meta["po_id"])
                record = po_id_map.get(po_id)
                if record:
                    cursor.execute("""
                        UPDATE po_log
                        SET submission_status = CASE
                                WHEN submission_status = 'Finance Review' THEN 'Finance Rejected'
                                ELSE submission_status
                            END
                        WHERE id = %s;
                    """, (record['id'],))
                    conn.commit()

                    notes = meta.get("notes") or "Finance Committee recommended for rejection."
                    voter = meta.get("voter") or meta.get("sender")
                    email_ts = to_utc_datetime(meta.get("timestamp"), fallback=now_utc)
                    msg_id = meta.get("message_id", "")

                    write_control_log(conn, record['po_number'], "Finance Review - Rejection", voter, notes, email_ts, message_id=msg_id)
                    if meta.get("imap_id") is not None:
                        committed_imap_ids.append(meta["imap_id"])
                    log(f"PO '{record['po_number']}' recorded as Finance Review - Rejection by {voter}.")

            # 2. PROCESS FINAL APPROVALS
            for meta in final_approvals:
                po_id = int(meta["po_id"])
                record = po_id_map.get(po_id)
                if not record:
                    continue

                po_number = record['po_number']
                actual_voter = meta.get("voter") or meta.get("sender")
                forwarded_by = meta.get("sender")
                email_ts = to_utc_datetime(meta.get("timestamp"), fallback=now_utc)
                msg_id = meta.get("message_id", "")

                auth_info = verify_approver_authority(cursor, actual_voter, 'Approval Authority')
                if not auth_info["authorized"]:
                    log(f"Unauthorized action attempt by {actual_voter} for PO {po_number}", "WARNING")
                    write_control_log(
                        conn, po_number, "Unauthorized Action Blocked", forwarded_by,
                        f"Voter {actual_voter} lacks approval authority.", email_ts, message_id=msg_id
                    )
                    if meta.get("imap_id") is not None:
                        committed_imap_ids.append(meta["imap_id"])
                    continue

                write_control_log(
                    conn, po_number, "Inbound Approval", actual_voter,
                    meta.get("notes") or "Approved via email reply.", email_ts, message_id=msg_id
                )

                new_status, detailed_status = evaluate_vote_outcome(cursor, record, po_number, now_utc)

                cursor.execute("""
                    UPDATE po_log
                    SET submission_status = %s, calculated_approval_status = %s
                    WHERE id = %s;
                """, (new_status, detailed_status, record['id']))
                conn.commit()

                if meta.get("imap_id") is not None:
                    committed_imap_ids.append(meta["imap_id"])

                log(f"PO '{po_number}' updated to {new_status.upper()} [{detailed_status}] (Vote logged by {actual_voter}).")

            # 3. PROCESS REJECTIONS
            for meta in final_rejections:
                po_id = int(meta["po_id"])
                record = po_id_map.get(po_id)
                if not record:
                    continue

                po_number = record['po_number']
                actual_voter = meta.get("voter") or meta.get("sender")
                forwarded_by = meta.get("sender")
                email_ts = to_utc_datetime(meta.get("timestamp"), fallback=now_utc)
                msg_id = meta.get("message_id", "")

                auth_info = verify_approver_authority(cursor, actual_voter, 'Approval Authority')
                if not auth_info["authorized"]:
                    log(f"Unauthorized rejection attempt by {actual_voter} for PO {po_number}", "WARNING")
                    write_control_log(
                        conn, po_number, "Unauthorized Action Blocked", forwarded_by,
                        f"Voter {actual_voter} lacks approval authority.", email_ts, message_id=msg_id
                    )
                    if meta.get("imap_id") is not None:
                        committed_imap_ids.append(meta["imap_id"])
                    continue

                write_control_log(
                    conn, po_number, "Inbound Rejection", actual_voter,
                    meta.get("notes") or "Marked as rejected via email reply.", email_ts, message_id=msg_id
                )

                _, detailed_status = evaluate_vote_outcome(cursor, record, po_number, now_utc)

                cursor.execute("""
                    UPDATE po_log
                    SET submission_status = 'Rejected', calculated_approval_status = %s
                    WHERE id = %s;
                """, (detailed_status, record['id']))
                conn.commit()

                if meta.get("imap_id") is not None:
                    committed_imap_ids.append(meta["imap_id"])

                log(f"PO ID '{record['id']}' updated to REJECTED [{detailed_status}] (Vote logged by {actual_voter}).")

        # Mark emails as \Seen only AFTER database updates have committed
        mark_emails_as_seen(mail, committed_imap_ids)

    except Exception as db_err:
        if conn:
            try:
                conn.rollback()
            except Exception:
                pass
        log(f"Database sync error: {db_err}", "CRITICAL")
    finally:
        if mail is not None:
            try:
                mail.logout()
            except Exception:
                pass
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def _parse_cli_args():
    import argparse

    parser = argparse.ArgumentParser(description="Process PO approval email replies.")
    parser.add_argument(
        "--po-id",
        type=int,
        default=None,
        help="Optional PO ID to scope email search and processing to a single PO.",
    )
    parser.add_argument(
        "--search-criteria",
        type=str,
        default=os.getenv("IMAP_SEARCH_CRITERIA", "ALL"),
        help="Base IMAP search criteria (default: ALL).",
    )
    return parser.parse_args()


if __name__ == "__main__":
    args = _parse_cli_args()
    env_po_id = os.getenv("TARGET_PO_ID")
    selected_po_id = args.po_id if args.po_id is not None else (int(env_po_id) if env_po_id and env_po_id.strip().isdigit() else None)
    process_replies(search_criteria=args.search_criteria, target_po_id=selected_po_id)
