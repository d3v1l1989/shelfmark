"""Release blocklist API routes.

Registers /api/blocklist CRUD endpoints for managing blocked releases.
All endpoints require an authenticated session and are user-scoped.
"""

import sqlite3

from flask import Flask, jsonify, request, session

from shelfmark.core.logger import setup_logger
from shelfmark.core.user_db import UserDB

logger = setup_logger(__name__)


def register_blocklist_routes(app: Flask, user_db: UserDB, login_required) -> None:
    """Register blocklist management routes on the Flask app."""

    def _get_user_id():
        """Get current user's DB id, falling back to None in no-auth mode."""
        return session.get("db_user_id")

    @app.route("/api/blocklist", methods=["GET"])
    @login_required
    def api_blocklist_list():
        user_id = _get_user_id()
        if user_id is None:
            return jsonify({"items": []})
        try:
            items = user_db.get_blocklist(int(user_id))
            return jsonify({"items": items})
        except Exception as e:
            logger.error("Failed to fetch blocklist: %s", e)
            return jsonify({"error": "Failed to fetch blocklist"}), 500

    @app.route("/api/blocklist/source-ids", methods=["GET"])
    @login_required
    def api_blocklist_source_ids():
        user_id = _get_user_id()
        if user_id is None:
            return jsonify({"source_ids": []})
        try:
            source_ids = user_db.get_blocklist_source_ids(int(user_id))
            return jsonify({"source_ids": source_ids})
        except Exception as e:
            logger.error("Failed to fetch blocklist source ids: %s", e)
            return jsonify({"error": "Failed to fetch blocklist"}), 500

    @app.route("/api/blocklist", methods=["POST"])
    @login_required
    def api_blocklist_add():
        user_id = _get_user_id()
        if user_id is None:
            return jsonify({"error": "User context required"}), 400

        data = request.get_json()
        source_id = (data.get("source_id") or "").strip() if data else ""
        if not source_id or len(source_id) > 1024:
            return jsonify({"error": "source_id is required and must be <= 1024 chars"}), 400

        try:
            entry_id = user_db.add_blocklist_entry(
                user_id=int(user_id),
                source_id=source_id,
                source=data.get("source"),
                indexer=data.get("indexer"),
                title=data.get("title"),
                fmt=data.get("format"),
                reason=data.get("reason", "auto_search_failure"),
            )
            return jsonify({"id": entry_id}), 201
        except sqlite3.IntegrityError:
            return jsonify({"error": "Release already blocklisted"}), 409
        except Exception as e:
            logger.error("Failed to add blocklist entry: %s", e)
            return jsonify({"error": "Failed to add blocklist entry"}), 500

    @app.route("/api/blocklist/<int:entry_id>", methods=["DELETE"])
    @login_required
    def api_blocklist_remove(entry_id: int):
        user_id = _get_user_id()
        if user_id is None:
            return jsonify({"error": "User context required"}), 400

        try:
            deleted = user_db.remove_blocklist_entry(int(user_id), entry_id)
            if not deleted:
                return jsonify({"error": "Entry not found"}), 404
            return jsonify({"success": True})
        except Exception as e:
            logger.error("Failed to remove blocklist entry: %s", e)
            return jsonify({"error": "Failed to remove entry"}), 500

    @app.route("/api/blocklist", methods=["DELETE"])
    @login_required
    def api_blocklist_bulk_remove():
        user_id = _get_user_id()
        if user_id is None:
            return jsonify({"error": "User context required"}), 400

        data = request.get_json()
        if not data or not isinstance(data.get("ids"), list):
            return jsonify({"error": "ids list is required"}), 400

        if len(data["ids"]) > 500:
            return jsonify({"error": "Maximum 500 entries per bulk delete"}), 400

        try:
            entry_ids = [int(i) for i in data["ids"]]
        except (TypeError, ValueError):
            return jsonify({"error": "ids must be a list of integers"}), 400

        try:
            count = user_db.remove_blocklist_entries(int(user_id), entry_ids)
            return jsonify({"deleted": count})
        except Exception as e:
            logger.error("Failed to bulk remove blocklist entries: %s", e)
            return jsonify({"error": "Failed to remove entries"}), 500
