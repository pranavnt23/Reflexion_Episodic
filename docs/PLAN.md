# Final Reflexion Agent Architecture

## Goal

Build a **technology-agnostic Reflexion agent architecture** for a dynamic text-to-SQL system.

The architecture should:
- support arbitrary user questions
- use a real database
- evaluate generated SQL dynamically without gold queries
- retry automatically on failure
- stream progress to the user
- return the final answer only after the Reflexion loop succeeds

---

## High-level architecture

The system has 7 logical components:

1. **User Interface / Client**
2. **Actor**
3. **Executor**
4. **Evaluator**
5. **Reflector**
6. **Memory**
7. **Final Answer Formatter**

These components are connected through a Reflexion retry loop.

---

## Final architecture flow

```text
[User Question]
      |
      v
[Actor]
      |
      v
[Executor]
   |       \
   |fail    \ success
   v         v
[Reflector] [Evaluator]
   |           |      \
   |           |fail   \ pass
   v           v        v
[Memory] <-----+   [Final Answer Formatter]
   |                        |
   +-------- retry ---------+
                            |
                            v
                 [Final Response Stream]
```

In parallel, the system may emit:

```text
[Progress Event Stream]
```

This progress stream is separate from the final response stream.

---

## Core design principle

There are **two classes of failure**:

### 1. Execution failure
The generated SQL cannot run.
Examples:
- syntax error
- missing table
- missing column
- unsafe query
- timeout

This is handled by the **Executor**.
The **Evaluator should not run** in this case.

### 2. Semantic failure
The SQL runs successfully but does not correctly answer the question.
Examples:
- missing filter
- wrong join
- wrong aggregation
- missing limit
- partial answer
- wrong result shape

This is handled by the **Evaluator**.

The **Reflector** handles both failure types by converting them into a reusable lesson.

---

# Component definitions

## 1. User Interface / Client

### Responsibility
- collect the user's natural language question
- display progress events while the Reflexion loop is running
- display the final answer after success
- display a graceful failure message if max retries are exhausted

### Inputs
- user question

### Outputs to user
- progress updates
- final answer
- optional debug trace

---

## 2. Actor

### Responsibility
Generate a candidate SQL query from:
- the user question
- database schema/context
- recent memory lessons

### Inputs
- user question
- schema summary
- memory buffer

### Output
Structured internal output, preferably:
- SQL only
- or small structured payload containing SQL

### Important design rule
The Actor is **not** a user-facing answer generator.
Its output is for internal system use only.

---

## 3. Executor

### Responsibility
Safely run the generated SQL against the database.

### Responsibilities include
- SQL safety validation
- execution
- runtime error capture
- result metadata extraction

### Input
- SQL query

### Output
A structured execution result containing:
- whether execution succeeded
- whether query was safe
- error message if any
- returned columns
- row count
- result preview

### Important design rule
If execution fails, the system must:
- skip the Evaluator
- send the failure directly to the Reflector

So the Executor is the source of truth for:
- syntax failure
- schema/runtime DB failure
- unsafe query rejection

---

## 4. Evaluator

### Responsibility
Judge whether successfully executed SQL actually answers the user's question.

### It runs only when
- the Executor succeeded

### Sub-components
The Evaluator has 2 logical layers:

#### A. Result Sanity Checker
Rule-based.

Checks things like:
- wrong answer shape
- suspicious row count
- missing aggregation for average/count questions
- missing ordering or limit for top-k questions
- missing grouping for grouped questions

#### B. Semantic Judge
A stricter semantic reasoning component.

Checks things like:
- missing filters
- wrong joins
- wrong grouping
- wrong aggregation
- partial answers
- mismatch between question intent and SQL result

### Input
- user question
- schema summary
- generated SQL
- successful execution result
- sanity flags

### Output
Structured evaluation result:
- pass/fail
- score/confidence
- failure type
- reason
- suggested fix

---

## 5. Reflector

### Responsibility
Transform failure information into a concise lesson for the next retry.

### Failure sources accepted by Reflector
The Reflector must support both:
- executor failure
- evaluator failure

### Input
- user question
- attempted SQL
- failure payload
- recent memory

### Output
A short natural-language lesson that helps the Actor do better next time.

### Good reflection characteristics
- short
- explicit
- actionable
- specific to the failure
- reusable in next attempt

---

## 6. Memory

### Responsibility
Store reflections from failed attempts.

### Purpose
The Memory is what makes the system Reflexion rather than plain retry.

The Actor uses this memory in the next attempt to avoid repeating mistakes.

### Suggested behavior
- store only recent lessons
- keep memory bounded
- pass memory back into the Actor prompt/input

### Input
- reflection text

### Output
- recent lessons for retry

---

## 7. Final Answer Formatter

### Responsibility
Generate the final user-facing answer after the SQL has passed evaluation.

### Input
- successful SQL
- execution result
- original user question

### Output
- final natural-language answer
- optional formatted table/result
- optional SQL shown in debug mode

### Important design rule
This component runs **only after** the Reflexion loop succeeds.

It should not be confused with the Actor.
The Actor generates SQL internally; the Final Answer Formatter produces the user-visible answer.

---

# Final control flow

## Step 1
User submits question.

## Step 2
Actor generates SQL using:
- user question
- schema
- memory

## Step 3
Executor attempts to run SQL.

### If executor fails
- send executor failure to Reflector
- Reflector generates lesson
- Memory is updated
- system retries Actor

### If executor succeeds
- send successful execution result to Evaluator

## Step 4
Evaluator checks semantic correctness.

### If evaluator fails
- send evaluator failure to Reflector
- Reflector generates lesson
- Memory is updated
- system retries Actor

### If evaluator passes
- send successful result to Final Answer Formatter
- return final response to user

---

# Streaming model

The system should support two distinct output channels.

## 1. Progress Event Stream
Used while the Reflexion loop is running.

Examples of events:
- trial started
- SQL generated
- query executing
- executor failed
- evaluator failed
- reflection created
- retrying
- evaluation passed

This stream gives transparency and prevents the user from waiting silently.

## 2. Final Response Stream
Used only after success.

Examples:
- final prose answer
- formatted result rows
- optional explanation or final SQL in debug mode

### Important design rule
Do not stream intermediate incorrect answers as if they were final.
Only stream the final answer after the loop succeeds.

---

# Retry policy

The Reflexion loop must not be infinite.

### Required retry controls
- maximum trials
- optional timeout budget
- graceful failure if budget exhausted

### On retry exhaustion
Return:
- failure summary
- last known issue
- optional last SQL
- optional reflection trace

---

# Failure routing summary

## If Executor fails
Route to:
- Reflector

Skip:
- Evaluator

## If Evaluator fails
Route to:
- Reflector

## If Evaluator passes
Route to:
- Final Answer Formatter

---

# Architecture summary in one line

The final system is:

> **Actor generates SQL -> Executor validates/runs it -> Evaluator judges successful executions -> Reflector converts failures into lessons -> Memory feeds the next retry -> Final Answer Formatter responds only after success.**

---

# Why this is the correct Reflexion architecture

This architecture captures the essential Reflexion pattern:
- try a full attempt
- evaluate the result
- convert failure into language
- store the lesson
- retry with memory

It is dynamic because:
- no gold SQL is required
- failures are judged at runtime
- the same architecture works for arbitrary user questions

It is also technology-agnostic because it does not assume:
- a specific LLM provider
- a specific database engine
- a specific backend framework
- a specific frontend/UI framework

It defines only the logical responsibilities and interactions.
