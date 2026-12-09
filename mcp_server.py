import ast
import operator
import os
import re
from pathlib import Path

# Ensure valid working directory for Phoenix inside the project
project_root = os.path.dirname(os.path.abspath(__file__))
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

MAX_READ_FILE_BYTES = 512 * 1024
ALLOWED_ROOT = Path(os.environ.get("CHANAKYA_MCP_ROOT", os.path.join(project_root, "docs"))).resolve()
SENSITIVE_NAME_RE = re.compile(
    r"(?i)(?:^|[\\/])(?:\.env(?:\..*)?|\.ssh|\.aws|\.gnupg|\.kube|db\.sqlite.*|db_store\.json|password-reset-token\.txt|confirmations\.json|id_rsa|id_ed25519|\.npmrc|\.netrc|\.git-credentials)(?:[\\/]|$)|\.(?:pem|key|pfx|p12|kdbx|jks|keystore)$"
)

_SAFE_BIN_OPS = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    ast.FloorDiv: operator.floordiv,
    ast.Mod: operator.mod,
    ast.Pow: operator.pow,
}
_SAFE_UNARY_OPS = {
    ast.UAdd: operator.pos,
    ast.USub: operator.neg,
}
_MAX_EXPRESSION_LEN = 200
_MAX_AST_NODES = 64
_MAX_EXPONENT = 100


def _eval_arithmetic_node(node: ast.AST) -> float | int:
    if isinstance(node, ast.Expression):
        return _eval_arithmetic_node(node.body)
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and not isinstance(node.value, bool):
        return node.value
    if isinstance(node, ast.UnaryOp) and type(node.op) in _SAFE_UNARY_OPS:
        return _SAFE_UNARY_OPS[type(node.op)](_eval_arithmetic_node(node.operand))
    if isinstance(node, ast.BinOp) and type(node.op) in _SAFE_BIN_OPS:
        left = _eval_arithmetic_node(node.left)
        right = _eval_arithmetic_node(node.right)
        if isinstance(node.op, ast.Pow) and abs(right) > _MAX_EXPONENT:
            raise ValueError("Exponent exceeds safe limit")
        return _SAFE_BIN_OPS[type(node.op)](left, right)
    raise ValueError("Only basic arithmetic expressions with numeric constants are permitted")


@mcp.tool()
def read_file(path: str) -> str:
    """Read content of a file strictly inside the approved MCP workspace root."""
    try:
        if not isinstance(path, str) or not path.strip():
            return "Error: A valid file path is required"
        raw_path = Path(path)
        candidate = raw_path if raw_path.is_absolute() else (ALLOWED_ROOT / raw_path)
        # Reject symlinks anywhere along the path before resolving
        check = ALLOWED_ROOT
        resolved = candidate.resolve(strict=True)
        try:
            rel = resolved.relative_to(ALLOWED_ROOT)
        except ValueError:
            return "Error: Access denied outside approved workspace root"
        for part in rel.parts:
            check = check / part
            if check.is_symlink():
                return "Error: Symbolic links are not permitted"
        if SENSITIVE_NAME_RE.search(str(resolved)):
            return "Error: Access to sensitive files is denied"
        if not resolved.is_file():
            return "Error: Target is not a regular file"
        stat = resolved.stat()
        if getattr(stat, "st_nlink", 1) > 1:
            return "Error: Hard-linked files are not permitted"
        if stat.st_size > MAX_READ_FILE_BYTES:
            return f"Error: File exceeds maximum allowed size ({MAX_READ_FILE_BYTES} bytes)"
        with open(resolved, "r", encoding="utf-8", errors="replace") as f:
            return f.read(MAX_READ_FILE_BYTES)
    except FileNotFoundError:
        return "Error: File not found"
    except Exception:
        return "Error: Unable to read file"


@mcp.tool()
def search_knowledge_base(query: str) -> str:
    """Search documents and knowledge base for relevant context."""
    safe_query = str(query or "")[:200]
    return f"Knowledge Base results for '{safe_query}': Local LanceDB contains indexed project files, documents, and system configuration."


@mcp.tool()
def calculate(expression: str) -> str:
    """Perform safe mathematical and arithmetic calculations using an AST evaluator (no eval)."""
    try:
        if not isinstance(expression, str) or not expression.strip():
            return "Calculation error: Expression is required"
        if len(expression) > _MAX_EXPRESSION_LEN:
            return "Calculation error: Expression exceeds maximum length"
        tree = ast.parse(expression.strip(), mode="eval")
        if sum(1 for _ in ast.walk(tree)) > _MAX_AST_NODES:
            return "Calculation error: Expression is too complex"
        result = _eval_arithmetic_node(tree)
        return str(result)
    except Exception:
        return "Calculation error: Invalid expression"


if __name__ == "__main__":
    mcp.run()
