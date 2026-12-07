#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Creates the reading MongoDB user that MyRocketSearch uses (K-016, point L5;
# step 3 in docs/install.md).
#
#   read -rs MONGO_ADMIN_PASSWORD && export MONGO_ADMIN_PASSWORD
#   read -rs READER_PASSWORD && export READER_PASSWORD
#   bash deploy/scripts/create-reader-user.sh
#
# Variables: MONGO_HOST (default 127.0.0.1:27017), MONGO_ADMIN_USER (default
# admin), MONGO_ADMIN_PASSWORD (required), READER_PASSWORD (required),
# MRS_READER_USER (default mrs_search), RCSEARCH_MONGO_DB (default rocketchat).
#
# The user gets exactly one role: `read` on Rocket.Chat's database. No write
# permission, no administration, no access to other databases. That this role is
# enough for operation — reading allowed, writing forbidden, opening a change
# stream on the database — is checked by deploy/scripts/verify-reader-user.js; it
# belongs to the procedure after the creation.
#
# Both passwords come only through the environment: arguments show up in the
# process list, and the shell history keeps them. The login in the mongosh
# script uses db.auth(), not a connection string.
set -euo pipefail

: "${MONGO_ADMIN_PASSWORD:?MONGO_ADMIN_PASSWORD missing (password of the admin account)}"
: "${READER_PASSWORD:?READER_PASSWORD missing (password of the new user)}"

MONGO_HOST="${MONGO_HOST:-127.0.0.1:27017}"
MONGO_ADMIN_USER="${MONGO_ADMIN_USER:-admin}"
MRS_DB="${RCSEARCH_MONGO_DB:-rocketchat}"
MRS_READER_USER="${MRS_READER_USER:-mrs_search}"

if ! command -v mongosh >/dev/null 2>&1; then
  echo "mongosh is missing. On the machine of the Rocket.Chat installation it runs in the Mongo container:" >&2
  echo "  docker exec -i <mongo-container> bash -s < deploy/scripts/create-reader-user.sh  (with the variables above)" >&2
  exit 2
fi

MRS_DB="$MRS_DB" MRS_READER_USER="$MRS_READER_USER" MRS_READER_PASSWORD="$READER_PASSWORD" \
MONGO_ADMIN_USER="$MONGO_ADMIN_USER" MONGO_ADMIN_PASSWORD="$MONGO_ADMIN_PASSWORD" \
  mongosh "$MONGO_HOST" --quiet --eval '
    const admin = db.getSiblingDB("admin");
    admin.auth(process.env.MONGO_ADMIN_USER, process.env.MONGO_ADMIN_PASSWORD);
    const dbName = process.env.MRS_DB;
    const name = process.env.MRS_READER_USER;
    const target = db.getSiblingDB(dbName);
    if (target.getUser(name)) {
      print(`User ${name} already exists on ${dbName} — nothing changed.`);
      print("To set a changed password: db.changeUserPassword(name, newPassword).");
      quit(0);
    }
    target.createUser({
      user: name,
      pwd: process.env.MRS_READER_PASSWORD,
      roles: [{ role: "read", db: dbName }],
    });
    print(`User ${name} created: role read on ${dbName}.`);
    print("Next step: have deploy/scripts/verify-reader-user.js run.");
  '
