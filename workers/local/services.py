"""Discover NograOS services and invoke one locally from the repository root."""
import argparse
import csv
import http.client
import json
from pathlib import Path
import sqlite3
import sys

from . import extract, text_inference
from .csv_input import csv_table

CATALOG = Path(__file__).resolve().parents[2] / "contracts" / "services.json"


def csv_records(stream, limits):
    names, rows = csv_table(stream, limits)
    return [dict(zip(names, row)) for row in rows]


def invoke_csv(args):
    if args.input == "-":
        return csv_records(sys.stdin.buffer, args.limits)
    with Path(args.input).open("rb") as stream:
        return csv_records(stream, args.limits)


def invoke_extraction(args):
    return extract.run_admitted(args.database, args.order_id, args.model, args.port)


def main():
    catalog = json.loads(CATALOG.read_text(encoding="utf-8"))
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("discover", help="print the machine-readable service catalog")
    invoke = commands.add_parser("invoke").add_subparsers(dest="service_id", required=True)
    invoke.add_parser("json-normalize", help="validate and normalize a bounded UTF-8 JSON document from standard input")
    text = invoke.add_parser("text-inference", help="run a bounded general text prompt from standard input")
    text_inference.arguments(text)
    text.set_defaults(run=text_inference.invoke)
    for service in catalog["services"]:
        if service["id"] == "text-inference":
            continue
        entry = invoke.add_parser(service["id"], help=service["description"])
        if service["id"] == "evidence-extraction":
            extract.add_arguments(entry)
            entry.set_defaults(run=invoke_extraction)
        elif service["id"] == "text-inference":
            text_inference.arguments(entry)
            entry.set_defaults(run=text_inference.invoke)
        elif service["id"] == "csv-to-records":
            entry.add_argument("input", help="CSV file path, or - for standard input")
            entry.set_defaults(run=invoke_csv, limits=service["input"]["limits"])
        else:
            raise ValueError(f"unregistered local implementation for {service['id']}")
    args = parser.parse_args()
    if args.command == "invoke" and args.service_id == "json-normalize":
        from .json_normalize import run_stdio
        return run_stdio()
    result = catalog if args.command == "discover" else args.run(args)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError, IndexError,
            http.client.HTTPException, csv.Error) as exc:
        sys.exit(f"nogra-services: {exc}")
