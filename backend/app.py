#!/usr/bin/env python3
# /opt/bitlog/app.py

import os
import re
import html
from decimal import Decimal
from datetime import datetime, timezone

from curse_words import censor

from flask import Flask, request, jsonify, abort, make_response, send_from_directory
import boto3
from botocore.exceptions import ClientError
from boto3.dynamodb.conditions import Key

import json
from cryptography.fernet import Fernet, InvalidToken

from datetime import date
from zoneinfo import ZoneInfo

# ==================== Config ====================
USERS_TABLE = os.getenv("USERS_TABLE", "journal_users")
ENTRIES_TABLE = os.getenv("ENTRIES_TABLE", "journal_entries")

region = os.getenv("AWS_REGION") or os.getenv("AWS_DEFAULT_REGION")
if not region:
    raise RuntimeError("AWS region not set; set AWS_REGION or AWS_DEFAULT_REGION")

dynamodb = boto3.resource("dynamodb", region_name=region)
users_tbl = dynamodb.Table(USERS_TABLE)
entries_tbl = dynamodb.Table(ENTRIES_TABLE)

app = Flask(__name__)
APP_VERSION = "date-epoch-day-2026-08-16-account-v3"
DAY_SECONDS = 86400
MAX_DATE_AGE_SECONDS = 84 * 60 * 60
MAX_DATE_FUTURE_SECONDS = 14 * 60 * 60

LOGIN_COOKIE_NAME = "bitlog_login"
LOGIN_COOKIE_MAX_AGE = 14 * 24 * 60 * 60

login_cookie_key = os.environ.get("LOGIN_COOKIE_KEY")
if not login_cookie_key:
    raise RuntimeError("LOGIN_COOKIE_KEY not set")

login_cipher = Fernet(login_cookie_key.encode())
# ==================== In-memory cache ====================
# Keyed by (endpoint, args_tuple). Cleared on any successful write.
_cache = {}


def cache_key():
    return (request.path, tuple(sorted(request.args.items())))


def invalidate_cache():
    _cache.clear()

# ==================== Text utils ====================
WORD_RE = re.compile(r"\b[\w’'-]+\b")
LINK_RE = re.compile(
    r"\[([^\]\n]+)\]\(((?:https?://)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:[/?#][^\s)]*)?)\)",
    re.IGNORECASE,
)
MAX_LINKS = 1
MAX_URL_CHARS = 100
MAX_TEXT_CHARS = 120


def visible_text(s: str) -> str:
    return LINK_RE.sub(r"\1", s or "")


def count_words(s: str) -> int:
    # Server still enforces <= 10 words, but we do NOT store this count.
    return len(WORD_RE.findall(visible_text(s)))


def entry_limit_error(s: str):
    links = LINK_RE.findall(s or "")
    if len(links) > MAX_LINKS:
        return f"max {MAX_LINKS} link"
    if any(len(url) > MAX_URL_CHARS for _, url in links):
        return f"links can be at most {MAX_URL_CHARS} characters"
    if len(visible_text(s)) > MAX_TEXT_CHARS:
        return f"max {MAX_TEXT_CHARS} characters"
    return None


def safe_text(s: str) -> str:
    # Keep what the user submitted, but escape for safe embedding in HTML UIs.
    # (Frontend can decode if needed.)
    return html.escape(s or "")


# ==================== Time helpers ====================
def now_epoch_utc_seconds() -> int:
    return int(datetime.now(timezone.utc).timestamp())
# ==================== Users ====================
def get_user(name: str):
    r = users_tbl.get_item(Key={"name": name})
    return r.get("Item")


def create_user(name: str, password: str):
    users_tbl.put_item(
        Item={"name": censor(name), "password": (password or "")},
        ConditionExpression="attribute_not_exists(#n)",
        ExpressionAttributeNames={"#n": "name"},
    )


def verify_password(user_item, provided: str) -> bool:
    return user_item.get("password", "") == (provided or "")
# ==================== Entries ====================
def query_user_range(
    name: str,
    ts_start: int = None,
    ts_end: int = None,
    limit: int = None,
    scan_forward: bool = True,
):
    """
    Query items for a user, optionally within a ts range.
    - Assumes entries table has PK: user (S), SK: ts (N).
    - Returns a flat list of items.
    """
    key_expr = Key("user").eq(name)
    if ts_start is not None and ts_end is not None:
        key_expr &= Key("ts").between(Decimal(ts_start), Decimal(ts_end))
    elif ts_start is not None:
        key_expr &= Key("ts").gte(Decimal(ts_start))
    elif ts_end is not None:
        key_expr &= Key("ts").lte(Decimal(ts_end))

    kwargs = {
        "KeyConditionExpression": key_expr,
        "ScanIndexForward": scan_forward,  # True = ascending
    }
    if limit:
        kwargs["Limit"] = limit

    items = []
    while True:
        r = entries_tbl.query(**kwargs)
        items.extend(r.get("Items", []))
        if "LastEvaluatedKey" not in r:
            break
        kwargs["ExclusiveStartKey"] = r["LastEvaluatedKey"]
        if limit and len(items) >= limit:
            items = items[:limit]
            break
    return items


def put_item(user: str, ts_sec: int, date_day: int, text: str):
    entries_tbl.put_item(
        Item={
            "user": user,
            "ts": Decimal(ts_sec),
            "date": Decimal(date_day),
            "text": text,
            "recovered": False,
        }
    )

def min_free_journal_day(ts_sec, zone):
    # Same 18-hour shift as the frontend's localUnixDay().
    journal_day = datetime.fromtimestamp(ts_sec - 18 * 3600, zone).date()
    return (journal_day - date(1970, 1, 1)).days - 1


def recovered_entry_days(items):
    zones = {}
    recovered_days = set()
    for it in items:
        name = it["user"]
        day = int(it["date"])
        key = (name, day)
        if key in recovered_days:
            continue
        if "recovered" in it:
            recovered = it["recovered"] is True
        else:
            # Older entries have no flag. Apply the posting cutoff using the
            # user's saved time zone (historical time zones are not stored).
            if name not in zones:
                user = get_user(name) or {}
                zones[name] = ZoneInfo(user.get("time_zone") or "UTC")
            recovered = day < min_free_journal_day(int(it["ts"]), zones[name])
        if recovered:
            recovered_days.add(key)
    return recovered_days

# ==================== Middleware & Errors ====================
@app.after_request
def mark(resp):
    resp.headers["X-Journal-Version"] = APP_VERSION
    resp.headers["Cache-Control"] = "no-store"
    return resp


@app.errorhandler(400)
@app.errorhandler(401)
@app.errorhandler(403)
@app.errorhandler(404)
@app.errorhandler(409)
@app.errorhandler(500)
def json_err(err):
    msg = getattr(err, "description", str(err))
    return jsonify({"ok": False, "message": msg}), getattr(err, "code", 500)


# ==================== Cookie ====================
def encode_saved_login(name: str, password: str) -> str:
    data = json.dumps(
        {
            "name": name,
            "password": password,
        },
        separators=(",", ":"),
    ).encode()

    return login_cipher.encrypt(data).decode()


def decode_saved_login(token: str):
    try:
        data = login_cipher.decrypt(token.encode())
        login = json.loads(data.decode())

        name = login.get("name")
        password = login.get("password")

        if not isinstance(name, str) or not isinstance(password, str):
            return None

        return name, password
    except (InvalidToken, ValueError, TypeError, json.JSONDecodeError):
        return None


def set_saved_login_cookie(resp, name: str, password: str):
    resp.set_cookie(
        LOGIN_COOKIE_NAME,
        encode_saved_login(name, password),
        max_age=LOGIN_COOKIE_MAX_AGE,
        secure=True,
        httponly=True,
        samesite="Lax",
        path="/",
    )

# ==================== API ====================
@app.route("/api/entry", methods=["POST"])
def create_entry():
    """
    Body: { text, date, time_zone? } (authenticated cookie)
      - date is a browser-supplied Unix day.
      - ts is always generated by the server.
      - Server enforces <= 10 words.
    Response: { ok, ts, date }
    """
    data = request.get_json(force=True, silent=False)

    name, account_user, _remember = bitlog_account.require_signed_in()
    text = censor(data.get("text") or "").strip()
    date_day = data.get("date")

    if not name:
        abort(400, "name required")
    if not text:
        abort(400, "text required")
    words = count_words(text)
    if words > 10:
        abort(400, f"max 10 words (have {words})")
    limit_error = entry_limit_error(text)
    if limit_error:
        abort(400, limit_error)
    if isinstance(date_day, bool) or not isinstance(date_day, int):
        abort(400, "date must be an integer Unix day")

    ts_sec = now_epoch_utc_seconds()
    date_sec = date_day * DAY_SECONDS

    if date_sec > ts_sec + MAX_DATE_FUTURE_SECONDS:
        abort(400, "date too far in the future")

    bitlog_account.update_time_zone(name, account_user, data.get("time_zone"))

    zone = ZoneInfo(account_user.get("time_zone") or "UTC")
    min_free_day = min_free_journal_day(ts_sec, zone)

    recovery_used = date_day < min_free_day

    if recovery_used:
        # A recovery cannot predate the user's first recorded journal day.
        entries = query_user_range(name)
        if not entries or date_day < min(int(e["date"]) for e in entries):
            abort(400, "date is earlier than first post")

        # Debit and insert must succeed or fail together.
        try:
            boto3.client("dynamodb", region_name=region).transact_write_items(
                TransactItems=[
                    {
                        "Update": {
                            "TableName": USERS_TABLE,
                            "Key": {"name": {"S": name}},
                            "UpdateExpression": "SET #c = #c - :one",
                            "ConditionExpression": "attribute_exists(#n) AND #c >= :one",
                            "ExpressionAttributeNames": {
                                "#n": "name",
                                "#c": "recovery_credits",
                            },
                            "ExpressionAttributeValues": {
                                ":one": {"N": "1"},
                            },
                        }
                    },
                    {
                        "Put": {
                            "TableName": ENTRIES_TABLE,
                            "Item": {
                                "user": {"S": name},
                                "ts": {"N": str(ts_sec)},
                                "date": {"N": str(date_day)},
                                "text": {"S": text},
                                "recovered": {"BOOL": True},
                            },
                            "ConditionExpression": "attribute_not_exists(#ts)",
                            "ExpressionAttributeNames": {"#ts": "ts"},
                        }
                    },
                ]
            )
        except ClientError as e:
            if e.response["Error"]["Code"] == "TransactionCanceledException":
                abort(409, "no recoveries available or conflicting post")
            abort(500, e.response["Error"]["Message"])
    else:
        try:
            put_item(name, ts_sec, date_day, text)
        except ClientError as e:
            abort(500, e.response["Error"]["Message"])

    invalidate_cache()
    return jsonify({
        "ok": True,
        "ts": ts_sec,
        "date": date_day,
        "recovery_used": recovery_used,
    })

@app.route("/api/saved_login", methods=["GET"])
def saved_login():
    token = request.cookies.get(LOGIN_COOKIE_NAME)
    if not token:
        return jsonify({"ok": False}), 404

    login = decode_saved_login(token)
    if login is None:
        return jsonify({"ok": False}), 404

    name, password = login

    user = get_user(name)
    if user is None or not verify_password(user, password):
        return jsonify({"ok": False}), 404

    return jsonify({
        "ok": True,
        "name": name,
        "password": password,
    })

@app.route("/api/user/<name>", methods=["GET"])
def user_entries(name):
    """
    Returns the user's entries sorted ascending by ts.
    Response: { name, entries: [{ts, date, text, recovered}, ...] }
    """
    ck = cache_key()
    if ck in _cache:
        return _cache[ck]
    items = query_user_range(name, scan_forward=True)
    recovered_days = recovered_entry_days(items)
    out = [
        {
            "ts": int(it["ts"]),
            "date": int(it["date"]),
            "text": censor(safe_text(it.get("text", ""))),
            "recovered": (it["user"], int(it["date"])) in recovered_days,
        }
        for it in items
    ]
    resp = jsonify({"name": name, "entries": out})
    _cache[ck] = resp
    return resp


@app.route("/api/calendar/<name>", methods=["GET"])
def calendar(name):
    """
    Returns entries with their explicit Unix day.
    Response: { entries: [{ts, date, text, recovered}, ...] }
    """
    ck = cache_key()
    if ck in _cache:
        return _cache[ck]
    items = query_user_range(name, scan_forward=True)
    recovered_days = recovered_entry_days(items)
    out = [
        {
            "ts": int(it["ts"]),
            "date": int(it["date"]),
            "text": censor(safe_text(it.get("text", ""))),
            "recovered": (it["user"], int(it["date"])) in recovered_days,
        }
        for it in items
    ]
    resp = jsonify({"entries": out})
    _cache[ck] = resp
    return resp


@app.route("/api/users", methods=["GET"])
def list_users():
    ck = cache_key()
    if ck in _cache:
        return _cache[ck]
    names = []
    kwargs = dict(ProjectionExpression="#n", ExpressionAttributeNames={"#n": "name"})
    while True:
        try:
            resp = users_tbl.scan(**kwargs)
        except ClientError as e:
            abort(500, e.response["Error"]["Message"])
        names.extend(censor(it["name"]) for it in resp.get("Items", []))
        if "LastEvaluatedKey" not in resp:
            break
        kwargs["ExclusiveStartKey"] = resp["LastEvaluatedKey"]
    names.sort(key=str.lower)
    result = jsonify({"users": names})
    _cache[ck] = result
    return result


@app.route("/api/all_recent", methods=["GET"])
def all_recent():
    """
    Returns recent entries across all users. Since the table is keyed by (user, ts),
    we do a table scan and sort client-side. (If this gets big, add a GSI.)
    Response: { entries: [{user, ts, date, text, recovered}, ...] }
    """
    ck = cache_key()
    if ck in _cache:
        return _cache[ck]

    try:
        limit = int(request.args.get("limit", "200"))
    except ValueError:
        limit = 200

    items = []
    kwargs = {}
    while True:
        try:
            resp = entries_tbl.scan(**kwargs)
        except ClientError as e:
            abort(500, e.response["Error"]["Message"])
        items.extend(resp.get("Items", []))
        if "LastEvaluatedKey" not in resp:
            break
        kwargs["ExclusiveStartKey"] = resp["LastEvaluatedKey"]

    # Sort by ts desc; if tie, by user asc.
    items.sort(key=lambda it: (int(it["ts"]), it.get("user", "")), reverse=True)
    recovered_days = recovered_entry_days(items)
    items = items[:limit]

    out = [
        {
            "user": censor(it.get("user", "")),
            "ts": int(it["ts"]),
            "date": int(it["date"]),
            "text": censor(safe_text(it.get("text", ""))),
            "recovered": (it["user"], int(it["date"])) in recovered_days,
        }
        for it in items
    ]
    result = jsonify({"entries": out})
    _cache[ck] = result
    return result


@app.route("/")
def root():
    if request.headers.get("Sec-Fetch-Dest") == "document":
        return send_from_directory("../frontend", "index.html")
    return all_recent()


@app.route("/api/health")
def health():
    try:
        _ = users_tbl.table_status
        _ = entries_tbl.table_status
        return jsonify({"ok": True})
    except Exception as e:
        return jsonify({"ok": False, "err": str(e)}), 500


@app.route("/api/version")
def version():
    return jsonify({"v": APP_VERSION})


import bitlog_account
bitlog_account.init_account(app, users_tbl, get_user, invalidate_cache)


if __name__ == "__main__":
    app.run("127.0.0.1", 8000, debug=False)
