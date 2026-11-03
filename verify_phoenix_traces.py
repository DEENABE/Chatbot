import urllib.request
import json

# Check Phoenix UI
ui_req = urllib.request.Request("http://127.0.0.1:6006/")
with urllib.request.urlopen(ui_req) as resp:
    print(f"Phoenix UI Status: {resp.status} (Server version: {resp.headers.get('x-phoenix-server-version', 'unknown')})")

# Query Phoenix GraphQL for projects and traces
query = """
query {
  projects {
    edges {
      node {
        name
        traceCount
      }
    }
  }
}
"""
gql_req = urllib.request.Request(
    "http://127.0.0.1:6006/graphql",
    data=json.dumps({"query": query}).encode("utf-8"),
    headers={"Content-Type": "application/json"}
)

try:
    with urllib.request.urlopen(gql_req) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        print("\nPhoenix Projects & Trace Counts:")
        for edge in data.get("data", {}).get("projects", {}).get("edges", []):
            node = edge.get("node", {})
            print(f"- Project: {node.get('name')} | Traces: {node.get('traceCount')}")
except Exception as e:
    print(f"GraphQL check info: {e}")

# Check spans table directly in Phoenix sqlite database
import sqlite3
import glob
import os

phoenix_dbs = glob.glob(r"D:\chatbot\.phoenix\**\*.db", recursive=True) + glob.glob(r"D:\chatbot\.phoenix\*.db")
print("\nFound Phoenix databases:", phoenix_dbs)
for db_path in phoenix_dbs:
    try:
        conn = sqlite3.connect(db_path)
        cur = conn.cursor()
        cur.execute("SELECT name, span_kind, status_code, attributes FROM spans ORDER BY start_time DESC LIMIT 5")
        rows = cur.fetchall()
        print(f"\nRecent Spans in {os.path.basename(db_path)} ({len(rows)} recorded):")
        for row in rows:
            attrs = json.loads(row[3]) if row[3] else {}
            print(f"  Span: {row[0]} | Kind: {row[1]} | Status: {row[2]}")
            if "http.route" in attrs:
                print(f"    Route: {attrs.get('http.route')}")
            if "tool.name" in attrs:
                print(f"    Tool: {attrs.get('tool.name')}")
            if "openinference.span.kind" in attrs:
                print(f"    OpenInference Kind: {attrs.get('openinference.span.kind')}")
        conn.close()
    except Exception as e:
        print(f"Error querying {db_path}: {e}")
