# Reflexion SQL Agent Plan

## High-level overview

Build a **text-to-SQL agent** with a **Reflexion outer loop**.

The system has 4 main parts:

1. **Actor**
   - Takes a user question and database schema.
   - Generates SQL.
   - Usually a cheaper model like Mistral/Qwen.

2. **Executor**
   - Runs the generated SQL against a SQLite database.
   - Enforces read-only access.
   - Returns execution status, columns, row count, and result rows/sample.

3. **Evaluator**
   - Dynamically decides whether the SQL is good enough.
   - Does **not** rely on prewritten gold SQL.
   - Runs **only after successful SQL execution**.
   - Uses 2 layers:
     - result sanity checks
     - semantic LLM judge

4. **Reflector**
   - Reads the failed attempt + evaluator feedback.
   - Produces a short lesson in natural language.
   - That lesson is stored in memory and used in the next retry.

This gives the Reflexion loop:

```text
User question
  -> Actor generates SQL
  -> Executor runs SQL
  -> if executor fails: Reflector writes lesson from executor error
  -> if executor succeeds: Evaluator returns pass/fail + reason
  -> if fail: Reflector writes lesson
  -> memory updated
  -> Actor retries with memory
```

The important difference from a normal retry loop is:
- the agent does not just retry blindly
- it retries **with explicit memory of why it failed**

---

## Target architecture

### Components

#### 1. Actor model
- Purpose: generate SQL
- Suggested model: cheaper/mid-tier model
- Input:
  - user question
  - database schema
  - recent memory reflections
  - optional previous SQL + feedback summary
- Output:
  - SQL only

#### 2. Executor
- Purpose: safely run SQL
- Input:
  - SQL string
- Output:
  - execution success/failure
  - error message if any
  - result metadata
  - sampled rows

#### 3. Evaluator
- Purpose: score correctness dynamically **after successful execution**
- Input:
  - question
  - schema
  - SQL
  - executor output
- Output:
  - pass/fail
  - score
  - failure type
  - reason
  - suggested fix

#### 4. Reflector model
- Purpose: convert failure feedback into a compact lesson
- Input:
  - question
  - attempted SQL
  - either executor error or evaluator result
  - memory
- Output:
  - concise reflection text

#### 5. Memory buffer
- Purpose: store lessons from failed trials
- Suggested size: last 3 reflections
- Format:
  - plain text bullet list or numbered lessons

---

## Step-by-step technical plan

## Step 1: User asks a question

Example question:

> Show the top 3 highest-rent 2 BHK homes in Adyar available for Family.

The system first collects:
- user question
- current DB schema summary
- memory buffer

### Schema representation
The actor and evaluator both need a schema summary, not raw `CREATE TABLE` dumps only.

Recommended schema prompt block:

```text
Table: listings
- listing_id (INTEGER)
- title (TEXT)
- address (TEXT)
- locality (TEXT)
- bhk (INTEGER)
- rent_rs (INTEGER)
- deposit_rs (INTEGER)
- size_sqft (INTEGER)
- furnishing (TEXT)
- property_age (TEXT)
- available_for (TEXT)
- possession (TEXT)

Relationships:
- listings.locality_id -> localities.locality_id
- listings.listing_id -> amenities.listing_id
```

If tables are many, include:
- table names
- main columns
- key relationships
- a few sample values for ambiguous categorical columns

This is important because both SQL generation and semantic judging get much better when the schema is explicit.

---

## Step 2: Actor generates SQL

The actor receives:
- question
- schema
- last 1-3 reflection memories

### Actor prompt goal
The actor should:
- generate one read-only SQL query
- use the schema correctly
- follow constraints from the question exactly
- avoid unsafe SQL

### Example actor output
The actor may generate:

```sql
SELECT title, rent_rs
FROM listings
WHERE locality = 'Adyar' AND bhk = 2
ORDER BY rent_rs DESC;
```

This SQL is **not fully correct** because it missed:
- `available_for = 'Family'`
- `LIMIT 3`

That is fine. Reflexion is meant for exactly this situation.

---

## Step 3: Executor runs the SQL safely

The executor is a strict DB interface.

### Executor requirements
- SQLite connection in read-only mode if possible
- reject any non-SELECT statements
- set timeout
- cap returned rows
- capture errors cleanly

### Recommended SQL safety checks
Before execution:
- reject if SQL contains:
  - `INSERT`
  - `UPDATE`
  - `DELETE`
  - `DROP`
  - `ALTER`
  - `ATTACH`
  - `PRAGMA` if not needed
  - multiple statements separated by `;`
- optionally parse SQL with a SQL parser for stronger safety

### Executor output format

```json
{
  "executed": true,
  "safe": true,
  "error": null,
  "columns": ["title", "rent_rs"],
  "row_count": 18,
  "rows_preview": [
    ["3 BHK in Saraswathi Symphony, Adyar", 55000],
    ["3 BHK in SAI PREM, Adyar", 50000],
    ["2 BHK in ...", 32000]
  ]
}
```

If execution fails:

```json
{
  "executed": false,
  "safe": true,
  "error": "no such column: rent",
  "columns": [],
  "row_count": 0,
  "rows_preview": []
}
```

---

## Step 4: Executor failure handling

The executor is the source of truth for operational SQL failures.

If the SQL does **not** execute, do **not** run the evaluator.
Instead:
- take the executor error directly
- send it to the reflector
- retry with memory

### Executor-side failures
These should be handled only by the executor:
- `unsafe_query`
- `syntax_error`
- `missing_table`
- `missing_column`
- `execution_error`

### Example
SQL:

```sql
SELECT AVG(rent) FROM listings;
```

If the real column is `rent_rs`, the executor returns:

```json
{
  "executed": false,
  "error": "no such column: rent"
}
```

This should immediately go to reflection. The evaluator should be skipped.

---

## Step 5: Evaluator runs only after successful execution

The evaluator decides whether the SQL should be accepted **only when the executor succeeded**.

# Layer 1: Result sanity evaluator

This is also mostly rule-based.

It checks whether the result shape fits the question.

### What it checks
- empty result when data likely should exist
- too many rows when the question asks for one summary value
- missing `LIMIT` for top-k questions
- missing ordering for max/min/top/bottom questions
- missing aggregation for average/count/sum questions
- wrong column count or wrong answer shape

### Heuristics by question type

#### If question contains
- `average`, `avg`, `mean`
  - expect one numeric value
  - SQL should likely contain `AVG(`
- `count`, `how many`
  - expect one numeric value
  - SQL should likely contain `COUNT(`
- `top 5`, `top 3`, `highest`, `lowest`
  - expect `ORDER BY`
  - expect `LIMIT`
- `per area`, `by locality`, `grouped by`
  - expect `GROUP BY`

### Example
Question:
> Top 3 highest-rent 2 BHK homes in Adyar available for Family.

SQL:

```sql
SELECT title, rent_rs
FROM listings
WHERE locality = 'Adyar' AND bhk = 2
ORDER BY rent_rs DESC;
```

Sanity evaluator catches:
- no `LIMIT 3`
- likely too many rows
- result shape is list rows, which is fine
- but constraints incomplete

This layer can already mark it suspicious, but the semantic judge will make the final call.

---

# Layer 2: Semantic LLM judge

This is the most important layer.

The LLM judge gets:
- question
- schema
- SQL
- execution output
- maybe some sanity flags

And answers:
- Did the SQL fully answer the question?
- Did it miss any filters, joins, aggregations, sorting, or limits?
- Is the result shape appropriate?
- If wrong, what is the single most important fix?

### Evaluator prompt structure

```text
You are a strict SQL evaluator.
Your task is to judge whether a generated SQL query correctly answers a user question.

Inputs:
1. User question
2. Database schema
3. Generated SQL
4. Execution result

Rules:
- A query is FAIL if it misses required filters, joins, grouping, ordering, or limits.
- A query is FAIL if it answers only part of the question.
- A query is FAIL if execution failed.
- Be strict.
- Return JSON only.
```

### Example semantic evaluator input

Question:
> Show the top 3 highest-rent 2 BHK homes in Adyar available for Family.

SQL:

```sql
SELECT title, rent_rs
FROM listings
WHERE locality = 'Adyar' AND bhk = 2
ORDER BY rent_rs DESC;
```

Execution output:
- executed = true
- row_count = 18
- columns = [title, rent_rs]

### Example semantic evaluator output

```json
{
  "pass": false,
  "score": 0.58,
  "failure_type": "missing_filter_and_limit",
  "reason": "The SQL filters Adyar and 2 BHK and sorts by rent descending, but it does not restrict results to Family listings and does not limit the output to the top 3 rows.",
  "suggested_fix": "Add available_for = 'Family' and LIMIT 3."
}
```

This output is exactly what Reflexion needs.

---

## Step 6: Reflector writes the lesson

The reflector is different from the evaluator.

- Evaluator = judge
- Reflector = teacher

The reflector takes:
- question
- attempted SQL
- evaluator result
- memory

And produces a short lesson that helps the next SQL attempt.

### Good reflection properties
- short
- concrete
- action-oriented
- mentions the exact missing thing
- avoids vague advice

### Bad reflection
> Be more careful and consider all conditions.

Too vague.

### Good reflection
> I filtered for Adyar and 2 BHK, but I missed two constraints from the question: `available_for = 'Family'` and `LIMIT 3`. In the next attempt, preserve the current sorting and add the missing filter and limit.

That is the type of reflection that a weaker actor can actually use.

---

## Step 7: Memory update

Store the reflection in a bounded memory buffer.

### Example memory

```text
1. I filtered location and BHK correctly, but missed `available_for = 'Family'` and `LIMIT 3`.
2. When the user asks for highest/top-k, always check for both `ORDER BY ... DESC` and `LIMIT k`.
```

### Memory policy
Use only the last 3 reflections.

Reason:
- too much memory pollutes the context
- older reflections may not apply
- bounded memory matches the paper's setup

---

## Step 8: Actor retries with memory

Now the actor sees:
- question
- schema
- memory lessons

### Retry output

```sql
SELECT title, rent_rs
FROM listings
WHERE locality = 'Adyar'
  AND bhk = 2
  AND available_for = 'Family'
ORDER BY rent_rs DESC
LIMIT 3;
```

Executor runs it again.
Evaluator checks again.
If pass, return final answer.
If fail, reflect again.

---

## Full example end-to-end

## User question

> What is the average rent of 2 BHK semi-furnished homes in Velachery available for Family?

---

## Trial 1

### Actor SQL

```sql
SELECT AVG(rent_rs)
FROM listings
WHERE locality = 'Velachery' AND bhk = 2;
```

### Executor result
- executes successfully
- returns one number

### Evaluator result

Execution layer:
- pass

Sanity layer:
- aggregation shape looks correct

Semantic judge:
- fail, because two constraints are missing:
  - `furnishing = 'Semi Furnished'`
  - `available_for = 'Family'`

Example output:

```json
{
  "pass": false,
  "score": 0.64,
  "failure_type": "missing_filters",
  "reason": "The SQL computes average rent for 2 BHK homes in Velachery but ignores the furnishing and tenant-type constraints from the question.",
  "suggested_fix": "Add filters for Semi Furnished and Family."
}
```

### Reflection

```text
I captured the locality and BHK correctly, but I ignored two required filters: furnishing must be `Semi Furnished` and available_for must be `Family`. Next query should keep AVG(rent_rs) and add both filters.
```

---

## Trial 2

### Actor SQL

```sql
SELECT AVG(rent_rs)
FROM listings
WHERE locality = 'Velachery'
  AND bhk = 2
  AND furnishing = 'Semi Furnished'
  AND available_for = 'Family';
```

### Executor
- pass

### Evaluator
- execution pass
- sanity pass
- semantic pass

Output:

```json
{
  "pass": true,
  "score": 0.96,
  "failure_type": null,
  "reason": "The SQL correctly computes the average rent for 2 BHK semi-furnished homes in Velachery available for Family.",
  "suggested_fix": null
}
```

Returned to user.

---

## Recommended evaluator output schema

This schema is used only after successful execution.

Use a strict JSON schema.

```json
{
  "pass": true,
  "score": 0.0,
  "failure_type": null,
  "reason": "",
  "suggested_fix": null,
  "sanity_flags": {
    "has_order_by": false,
    "has_limit": false,
    "has_group_by": false,
    "looks_like_aggregate": false,
    "row_count_ok": true,
    "shape_ok": true
  }
}
```

### Fields
- `pass`: final boolean decision
- `score`: confidence / quality score
- `failure_type`: machine-readable reason
- `reason`: human-readable explanation
- `suggested_fix`: short actionable fix
- `sanity_flags`: auxiliary info from rule checks

---

## Failure type taxonomy

Split failure types into two groups.

### Executor failure types
- `unsafe_query`
- `syntax_error`
- `missing_table`
- `missing_column`
- `execution_error`

### Evaluator failure types
- `missing_filter`
- `missing_filters`
- `wrong_join`
- `wrong_aggregation`
- `wrong_grouping`
- `wrong_ordering`
- `missing_limit`
- `empty_result`
- `overbroad_query`
- `wrong_result_shape`
- `partial_answer`

This helps later for analytics and reflection quality checks.

---

## Technical implementation details

## A. Executor implementation

### SQL safety
Recommended flow:
1. strip whitespace
2. ensure only one statement
3. allow only `SELECT` and maybe `WITH`
4. reject mutation keywords
5. optionally parse with `sqlglot` or similar

### SQLite execution
Recommended runtime settings:
- read-only connection if possible
- `LIMIT` cap at application layer for previews
- fetch:
  - all rows if small
  - preview rows if large

### Returned metadata
Store:
- SQL
- execution time
- row count
- columns
- rows preview
- raw error

---

## B. Sanity evaluator implementation

This runs only when `executed = true`.

Use deterministic Python rules.

### Inputs
- question text
- SQL text
- executor output

### Example rule patterns
If question contains `top` or `highest`:
- expect `ORDER BY`
- expect `LIMIT`

If question contains `average`:
- expect `AVG(`
- expect one numeric row

If question contains `by locality`:
- expect `GROUP BY`

If question contains `how many`:
- expect `COUNT(`

This layer should not try to solve the full semantics; it just catches easy mismatches fast.

---

## C. LLM semantic evaluator implementation

This also runs only when `executed = true`.

### Why a strong model is needed
This step requires:
- comparing question constraints with SQL logic
- checking if filters/joins are missing
- checking whether the returned result shape matches intent

This is where a stronger model is worth the cost.

### Recommended prompt inputs
- user question
- schema summary
- generated SQL
- execution output
- sanity flags

### Prompt rule
Force strict JSON output.

### Example prompt sketch

```text
User question:
{question}

Schema:
{schema_summary}

Generated SQL:
{sql}

Execution output:
{execution_json}

Sanity flags:
{sanity_json}

Decide whether the SQL fully answers the question.
Return JSON with:
pass, score, failure_type, reason, suggested_fix.
Be strict. Missing any required condition means fail.
```

---

## D. Reflector implementation

The reflector must accept two failure sources:
- executor failure
- evaluator failure

The reflector prompt should be separate from the evaluator prompt.

### Reflector input
- question
- attempted SQL
- evaluator output
- memory

### Reflector output format
Short paragraph or 2 bullets max.

### Example prompt sketch

```text
You are writing a short self-reflection for a SQL agent.
Given the failed SQL attempt and evaluator feedback, produce a concise lesson for the next attempt.
Be concrete. Mention exact missing filters, joins, grouping, ordering, or limits.
Do not repeat the whole question.
Keep it under 80 words.
```

---

## E. Actor retry implementation

The actor prompt should include:
- user question
- schema
- memory lessons
- last SQL attempt summary if useful

### Important prompt rule
Ask for:
- SQL only
- no markdown
- no explanation

This reduces parsing problems.

---

## End-to-end control flow pseudocode

```python
memory = []

for trial in range(max_trials):
    sql = actor.generate_sql(
        question=user_question,
        schema=schema_summary,
        memory=memory[-3:]
    )

    execution = executor.run(sql)

    if not execution["executed"]:
        failure = {
            "source": "executor",
            "type": "execution_error",
            "reason": execution["error"]
        }
        reflection = reflector.reflect(
            question=user_question,
            sql=sql,
            failure=failure,
            memory=memory[-3:]
        )
        memory.append(reflection)
        continue

    sanity = sanity_evaluator.check(user_question, sql, execution)
    eval_result = semantic_evaluator.judge(
        question=user_question,
        schema=schema_summary,
        sql=sql,
        execution=execution,
        sanity=sanity
    )

    if eval_result["pass"]:
        return {
            "sql": sql,
            "result": execution,
            "trials": trial + 1,
            "memory": memory
        }

    failure = {
        "source": "evaluator",
        "type": eval_result["failure_type"],
        "reason": eval_result["reason"],
        "suggested_fix": eval_result["suggested_fix"]
    }
    reflection = reflector.reflect(
        question=user_question,
        sql=sql,
        failure=failure,
        memory=memory[-3:]
    )
    memory.append(reflection)

return failure_response
```

---

## Why this evaluator is correct for Reflexion

This design matches the paper's core idea:
- the agent does a full attempt
- an evaluator decides pass/fail
- a reflection step converts failure into language
- that language becomes memory for the next attempt

This is better than a fixed gold-SQL setup because:
- it works for arbitrary user questions
- it behaves like a real agent system
- it demonstrates the actual Reflexion pattern instead of benchmark-only grading

---

## Final recommended stack

### Actor
- Mistral / Qwen / similar mid-tier model

### Evaluator
- Rule-based sanity checks
- Strong LLM semantic judge

### Reflector
- Strong LLM

### Memory
- last 3 reflections

### Database
- real multi-table dataset
- read-only SQL execution

This gives the cleanest, most defensible Reflexion demo.
