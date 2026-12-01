#!/usr/bin/env python3
"""Email at-risk Bitlog users in the 3 hours before their journal day rolls over.

Run this once every 5 minutes with a systemd timer. Dates use the same 18-hour
absolute shift as the browser's localUnixDay(), including DST behavior. A
missing yesterday becomes unrecoverable when the journal day rolls over (6 PM
in the user's last known timezone), so reminders go out from about 3 PM.
Exits nonzero if any reminder failed, so systemd marks the run as failed.
"""

import argparse
import logging
import os
import smtplib
import ssl
import sys
from datetime import date, datetime, timedelta, timezone
from email.message import EmailMessage
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from botocore.exceptions import ClientError
from app import query_user_range, users_tbl

logger = logging.getLogger("bitlog.streak_reminders")
EPOCH_DATE = date(1970, 1, 1)
JOURNAL_SHIFT = timedelta(hours=18)
REMINDER_LEAD = timedelta(hours=3)


def journal_day_for_zone(now_utc, zone):
    """Mirror: new Date(Date.now() - 18 * 60 * 60 * 1000) in user's zone."""
    shifted_day = (now_utc - JOURNAL_SHIFT).astimezone(zone).date()
    return (shifted_day - EPOCH_DATE).days


def reminder_context(now_utc, time_zone):
    """Return (journal_day, missing_day) only in the 3 hours before rollover."""
    try:
        zone = ZoneInfo(time_zone)
    except (ZoneInfoNotFoundError, ValueError, TypeError):
        return None

    today_day = journal_day_for_zone(now_utc, zone)
    # Every run in the window may send, so a missed timer run is retried
    # later; claim_reminder() keeps it to one email per missing day.
    if journal_day_for_zone(now_utc + REMINDER_LEAD, zone) == today_day:
        return None
    return today_day, today_day - 1


def iter_subscribed_users():
    """Scan a small deployment's user table, reading no passwords."""
    kwargs = {
        "ProjectionExpression": "#name, #email, #enabled, #tz, #sent",
        "ExpressionAttributeNames": {
            "#name": "name",
            "#email": "email",
            "#enabled": "reminders_enabled",
            "#tz": "time_zone",
            "#sent": "last_streak_reminder_day",
        },
    }
    while True:
        page = users_tbl.scan(**kwargs)
        for user in page.get("Items", []):
            if user.get("reminders_enabled") is True and user.get("email") and user.get("time_zone"):
                yield user
        last = page.get("LastEvaluatedKey")
        if not last:
            break
        kwargs["ExclusiveStartKey"] = last


def at_risk(user_name, today_day, now_utc):
    """The yesterday gap will be unfillable at the next journal rollover.

    For a streak to be at risk, the day before yesterday must exist, while
    yesterday does not. Presence of a current-day post doesn't fix the gap.
    """
    start = int((now_utc - timedelta(days=10)).timestamp())
    posts = query_user_range(user_name, ts_start=start, scan_forward=False)
    days = {int(post["date"]) for post in posts}
    return (today_day - 2) in days and (today_day - 1) not in days


def send_email(destination, subject, body):
    host = os.environ.get("SMTP_HOST", "smtp.purelymail.com")
    port = int(os.environ.get("SMTP_PORT", "465"))
    username = os.environ["SMTP_USERNAME"]
    password = os.environ["SMTP_PASSWORD"]
    sender = os.environ.get("SMTP_FROM", username)

    message = EmailMessage()
    message["From"] = sender
    message["To"] = destination
    message["Subject"] = subject
    message.set_content(body)

    with smtplib.SMTP_SSL(host, port, context=ssl.create_default_context(), timeout=20) as smtp:
        smtp.login(username, password)
        smtp.send_message(message)


def claim_reminder(user, missing_day):
    """Mark the reminder sent *before* sending, so no run can email twice.

    Fails if this missing date was already claimed or the settings changed.
    """
    try:
        users_tbl.update_item(
            Key={"name": user["name"]},
            UpdateExpression="SET #sent = :day",
            ConditionExpression=(
                "#enabled = :yes AND #email = :email AND #tz = :tz AND "
                "(attribute_not_exists(#sent) OR #sent <> :day)"
            ),
            ExpressionAttributeNames={
                "#enabled": "reminders_enabled",
                "#email": "email",
                "#tz": "time_zone",
                "#sent": "last_streak_reminder_day",
            },
            ExpressionAttributeValues={
                ":yes": True,
                ":email": user["email"],
                ":tz": user["time_zone"],
                ":day": missing_day,
            },
        )
        return True
    except ClientError as exc:
        if exc.response.get("Error", {}).get("Code") == "ConditionalCheckFailedException":
            logger.warning("Reminder already claimed or preferences changed for user=%s", user["name"])
            return False
        raise


def release_reminder(user, missing_day):
    """Undo a claim after a failed send, so the next run retries."""
    try:
        users_tbl.update_item(
            Key={"name": user["name"]},
            UpdateExpression="REMOVE #sent",
            ConditionExpression="#sent = :day",
            ExpressionAttributeNames={"#sent": "last_streak_reminder_day"},
            ExpressionAttributeValues={":day": missing_day},
        )
    except ClientError:
        logger.error("Could not release reminder claim: user=%s", user["name"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true", help="Check eligibility, do not send")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

    now_utc = datetime.now(timezone.utc)
    url = os.environ.get("BITLOG_URL", "https://bitlog.joukov.com/")
    scanned = eligible = sent = failed = 0

    for user in iter_subscribed_users():
        scanned += 1
        context = reminder_context(now_utc, user["time_zone"])
        if context is None:
            continue
        today_day, missing_day = context
        if int(user.get("last_streak_reminder_day", -1)) == missing_day:
            continue

        try:
            if not at_risk(user["name"], today_day, now_utc):
                continue
            eligible += 1
            if args.dry_run:
                logger.info("DRY RUN: at-risk user=%s zone=%s", user["name"], user["time_zone"])
                continue

            if not claim_reminder(user, missing_day):
                continue
            missing_date = (EPOCH_DATE + timedelta(days=missing_day)).isoformat()
            try:
                send_email(
                    user["email"],
                    "Bitlog: protect your streak before tonight's cutoff",
                    (
                        f"Your Bitlog streak needs an entry for {missing_date}.\n\n"
                        "You can still backfill that missing day in Bitlog, but the "
                        "opportunity disappears when your journal day rolls over "
                        "this evening.\n\n"
                        f"Post now: {url}\n\n"
                        "You can disable these reminders in your account settings.\n"
                    ),
                )
            except Exception:
                release_reminder(user, missing_day)
                raise
            sent += 1
            logger.info("Sent streak reminder: user=%s zone=%s", user["name"], user["time_zone"])
        except Exception as exc:
            failed += 1
            # SMTP errors can contain the address; strip it before logging.
            detail = str(exc).replace(user["email"], "<email>")
            logger.error("Streak reminder failed: user=%s error=%s: %s", user["name"], type(exc).__name__, detail)

    logger.info("Scanned=%d at_risk=%d sent=%d failed=%d dry_run=%s", scanned, eligible, sent, failed, args.dry_run)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
