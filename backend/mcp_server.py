import sys
import os

# Ensure valid working directory for Phoenix inside the project
project_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.environ.setdefault("PHOENIX_WORKING_DIR", os.path.join(project_root, ".phoenix"))
os.environ.setdefault("PHOENIX_COLLECTOR_ENDPOINT", "http://127.0.0.1:6006")

from phoenix.otel import register
from openinference.instrumentation.mcp import MCPInstrumentor

# In MCP server script, add register(project_name='ai-mcp-pipeline', verbose=False) and MCPInstrumentor().instrument() so stdio JSON-RPC communication does not break
register(project_name="ai-mcp-pipeline", verbose=False)
MCPInstrumentor().instrument()

from mcp.server.mcpserver import MCPServer

# Initialize MCP Server
mcp = MCPServer("Chanakya-MCP-Server")


@mcp.tool()
def read_file(path: str) -> str:
    """Read content of a file in the workspace."""
    try:
        if not os.path.exists(path):
            return f"Error: File {path} not found"
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            return f.read()
    except Exception as e:
        return f"Error reading file: {e}"


@mcp.tool()
def search_knowledge_base(query: str) -> str:
    """Search documents and knowledge base for relevant context."""
    return f"Knowledge Base results for '{query}': Local LanceDB contains indexed project files, documents, and system configuration."


@mcp.tool()
def calculate(expression: str) -> str:
    """Perform mathematical and arithmetic calculations."""
    try:
        allowed = {"__builtins__": None}
        result = eval(expression, allowed, {})
        return str(result)
    except Exception as e:
        return f"Calculation error: {e}"


if __name__ == "__main__":
    mcp.run()
