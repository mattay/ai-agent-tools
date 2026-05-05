import type { ExtensionAPI, ToolCallEvent, ToolResultEvent } from "@mariozechner/pi-coding-agent";
import { isToolCallEventType, isToolResultEventType } from "@mariozechner/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";

// Global log directory
const LOG_DIR = `${process.env.HOME}/.pi-agent-logs`;
const SESSION_FILE = `${LOG_DIR}/current-session.txt`;

// Get or create session ID
function getSessionId(): string {
  try {
    if (fs.existsSync(SESSION_FILE)) {
      return fs.readFileSync(SESSION_FILE, "utf-8").trim();
    }
  } catch (e) {
    // Ignore
  }
  
  const sessionId = new Date().toISOString().replace(/[:.]/g, "-");
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.writeFileSync(SESSION_FILE, sessionId);
  return sessionId;
}

// Get today's log file
function getLogFilePath(): string {
  const date = new Date().toISOString().split("T")[0];
  return path.join(LOG_DIR, `tool-usage-${date}.log`);
}

// Count characters (raw data - more accurate than token estimate)
function countCharacters(content: any): number {
  if (typeof content === "string") {
    return content.length;
  }
  if (Array.isArray(content)) {
    return content.reduce((sum, item) => {
      if (item.type === "text") return sum + (item.text?.length || 0);
      return sum + 100; // rough estimate for non-text content
    }, 0);
  }
  return JSON.stringify(content).length;
}

// Log a tool call or result
// IMPORTANT: tokenExpense refers to the tool RESULT tokens (what becomes model input)
function logEntry(
  event: string,
  toolName: string,
  toolCallId: string,
  input: any,
  output?: any,
  error?: boolean,
  charExpense?: number // Character count of the RESULT (raw data)
) {
  const sessionId = getSessionId();
  const cwd = process.cwd();
  const timestamp = new Date().toISOString();
  
  // Format the command/file info
  let commandOrFile = "";
  let charCount = 0;
  
  if (toolName === "bash" && input?.command) {
    // Strip newlines and replace with semicolons to keep single line
    const cleanCommand = input.command.replace(/\n/g, "; ").substring(0, 100);
    commandOrFile = cleanCommand;
    charCount = input.command.length;
  } else if (toolName === "read" && input?.path) {
    commandOrFile = `${input.path}${input.offset ? ` (lines ${input.offset}-${input.offset + (input.limit || 0)}` : ""}`;
    charCount = input.path.length;
  } else if (toolName === "edit" && input?.path) {
    commandOrFile = input.path;
    charCount = (input.oldText?.length || 0) + (input.newText?.length || 0);
  } else if (toolName === "write" && input?.path) {
    commandOrFile = input.path;
    charCount = input.content?.length || 0;
  }
  
  // Use charExpense if provided (for tool_result), otherwise use input char count
  const charCost = charExpense !== undefined ? charExpense : charCount;
  
  // Create log line - log character count (raw data)
  const logLine = [
    timestamp,
    sessionId,
    cwd,
    toolName,
    commandOrFile,
    charCost.toString(), // Raw character count (user can convert to tokens if needed: chars/4)
    `${event} - ${error ? "ERROR" : "OK"}`
  ].join(" | ");
  
  // Append to log file
  const logFile = getLogFilePath();
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.appendFileSync(logFile, logLine + "\n");
}

export default function (pi: ExtensionAPI) {
  // Log session start
  pi.on("session_start", async (event, ctx) => {
    const sessionId = getSessionId();
    ctx.ui.notify(`Tool Logger active (Session: ${sessionId})`, "info");
  });
  
  // Store tool calls temporarily, then log when result comes
  const pendingCalls = new Map<string, {
    toolName: string;
    input: any;
    startTime: number;
  }>();

  // On tool_call: store the call info (don't log yet)
  pi.on("tool_call", async (event: ToolCallEvent, ctx) => {
    pendingCalls.set(event.toolCallId, {
      toolName: event.toolName,
      input: event.input,
      startTime: Date.now()
    });
  });
  
  // On tool_result: combine call + result into ONE entry
  // KEY: We want ONE entry per operation (command + result chars)
  pi.on("tool_result", async (event: ToolResultEvent, ctx) => {
    const pending = pendingCalls.get(event.toolCallId);
    if (!pending) return;
    
    // Calculate character count of the RESULT (what becomes model input)
    const resultChars = countCharacters(event.content);
    
    // Log ONE entry combining call info + result chars
    logEntry(
      "op", // Changed: single entry per operation
      event.toolName,
      event.toolCallId,
      pending.input, // the original command
      event.content, // the result (for char calculation)
      event.isError,
      resultChars // the expense (character count)
    );
    
    pendingCalls.delete(event.toolCallId);
  });
  
  // Register a command to view logs
  pi.registerCommand("logs", {
    description: "View tool usage logs",
    handler: async (args, ctx) => {
      const logFile = getLogFilePath();
      if (fs.existsSync(logFile)) {
        const content = fs.readFileSync(logFile, "utf-8");
        ctx.ui.notify(content, "info");
      } else {
        ctx.ui.notify("No logs yet for today", "info");
      }
    },
  });
  
  // Register a command to show stats
  pi.registerCommand("log-stats", {
    description: "Show tool usage statistics",
    handler: async (args, ctx) => {
      const logDir = LOG_DIR;
      if (!fs.existsSync(logDir)) {
        ctx.ui.notify("No logs found", "info");
        return;
      }
      
      const files = fs.readdirSync(logDir).filter(f => f.startsWith("tool-usage-"));
      let totalLines = 0;
      for (const file of files) {
        const content = fs.readFileSync(path.join(logDir, file), "utf-8");
        totalLines += content.split("\n").filter(l => l.trim()).length;
      }
      
      ctx.ui.notify(`Total log entries: ${totalLines}\nLog files: ${files.length}`, "info");
    },
  });
}
