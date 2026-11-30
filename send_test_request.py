import urllib.request
import json

url = "http://127.0.0.1:8000/api/chat"
headers = {"Content-Type": "application/json"}

# Test Request 1: General Query with Knowledge Base Search tool
payload1 = {
    "message": "What is the status of the local knowledge base in Chanakya?",
    "model": "llama3"
}

print("Sending Request 1 to /api/chat...")
req1 = urllib.request.Request(url, data=json.dumps(payload1).encode("utf-8"), headers=headers)
with urllib.request.urlopen(req1) as resp:
    res1 = json.loads(resp.read().decode("utf-8"))
    print("Response 1:", json.dumps(res1, indent=2))

# Test Request 2: Math Query with Calculate tool
payload2 = {
    "message": "Calculate 150 * 4 + 25",
    "model": "llama3"
}

print("\nSending Request 2 to /api/chat...")
req2 = urllib.request.Request(url, data=json.dumps(payload2).encode("utf-8"), headers=headers)
with urllib.request.urlopen(req2) as resp:
    res2 = json.loads(resp.read().decode("utf-8"))
    print("Response 2:", json.dumps(res2, indent=2))

# Test Request 3: Dedicated MCP Tool call
tool_url = "http://127.0.0.1:8000/api/mcp/tool"
payload3 = {
    "tool": "read_file",
    "arguments": {"path": "README.md"}
}

print("\nSending Request 3 to /api/mcp/tool...")
req3 = urllib.request.Request(tool_url, data=json.dumps(payload3).encode("utf-8"), headers=headers)
with urllib.request.urlopen(req3) as resp:
    res3 = json.loads(resp.read().decode("utf-8"))
    print("Response 3 (first 120 chars):", json.dumps(res3.get("result", "")[:120]))

print("\nALL TEST REQUESTS COMPLETED SUCCESSFULLY!")
