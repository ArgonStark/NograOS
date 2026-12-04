"""Run the standalone CSV summary worker with CSV on standard input."""
import csv
import json
import signal
import sys

from .csv_input import csv_table


LIMITS = {"max_input_bytes": 65_536, "max_data_rows": 500, "max_columns": 32, "max_header_name_bytes": 128}
MAX_SECONDS = 1


def summarize_csv(stream):
    headers, rows = csv_table(stream, LIMITS)
    return {
        "version": 1,
        "service_id": "csv-summary",
        "headers": headers,
        "column_count": len(headers),
        "row_count": sum(1 for _ in rows),
    }


def expired(*_):
    raise TimeoutError


def main():
    if len(sys.argv) != 1:
        print("csv-summary: expected CSV on stdin", file=sys.stderr)
        return 2
    previous = signal.signal(signal.SIGALRM, expired)
    try:
        signal.setitimer(signal.ITIMER_REAL, MAX_SECONDS)
        result = summarize_csv(sys.stdin.buffer)
    except TimeoutError:
        print("csv-summary: timeout", file=sys.stderr)
        return 124
    except (csv.Error, ValueError):
        print("csv-summary: invalid CSV or input limit exceeded", file=sys.stderr)
        return 2
    except OSError:
        print("csv-summary: input unavailable", file=sys.stderr)
        return 1
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
