"""Switch website-initiated linking only after Amazon publishes the production skill."""
import argparse
import json
import subprocess
import tempfile
import time

STACK = "velux-production-portal"
AWS = ["aws", "--profile", "velux", "--region", "eu-west-1", "--output", "json", "--no-cli-pager"]


def require(condition, reason):
    if not condition:
        raise SystemExit(reason)


def call(command, payload=None):
    # Keep secrets out of arguments, logs, the repository and terminal output.
    with tempfile.TemporaryFile(mode="w+") as stream:
        if payload is not None:
            json.dump(payload, stream)
            stream.seek(0)
        result = subprocess.run(command, stdin=stream, capture_output=True, timeout=120)
    require(result.returncode == 0, "Command failed. Check AWS and ASK sessions and the portal stack status.")
    return json.loads(result.stdout) if result.stdout.strip() else {}


def aws(*args, **kwargs):
    return call([*AWS, *args], **kwargs)


def stack():
    value = aws("cloudformation", "describe-stacks", "--stack-name", STACK)["Stacks"][0]
    require(value["StackStatus"] in ("CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"),
            "Wait for a stable production portal stack.")
    return {p["ParameterKey"]: p["ParameterValue"] for p in value["Parameters"]}


def verify_published(skill_id, endpoint):
    inventory = call(["ask", "smapi", "list-skills-for-vendor"])
    require(any(s.get("skillId") == skill_id and s.get("stage") == "live"
                and s.get("publicationStatus") == "PUBLISHED" for s in inventory["skills"]),
            "Amazon does not list this production skill as published. No changes made.")
    manifest = call(["ask", "smapi", "get-skill-manifest", "--skill-id", skill_id,
                     "--stage", "live"])["manifest"]
    home = manifest["apis"]["smartHome"]
    require(home["endpoint"]["uri"] == home["regions"]["EU"]["endpoint"]["uri"] == endpoint,
            "The live skill does not use this production endpoint. No changes made.")


def change_stage(params):
    # Use the deployed template and preserve every parameter except SkillStage.
    parameters = [{"ParameterKey": k, **({"ParameterValue": "live"} if k == "SkillStage"
                                        else {"UsePreviousValue": True})} for k in params]
    aws("cloudformation", "update-stack", "--stack-name", STACK, "--use-previous-template",
        "--capabilities", "CAPABILITY_IAM", "--parameters", json.dumps(parameters))
    for _ in range(90):
        time.sleep(4)
        status = aws("cloudformation", "describe-stacks", "--stack-name", STACK)["Stacks"][0]["StackStatus"]
        if status == "UPDATE_COMPLETE":
            return
        require(status in ("UPDATE_IN_PROGRESS", "UPDATE_COMPLETE_CLEANUP_IN_PROGRESS"),
                "Portal update did not succeed. Inspect CloudFormation before retrying.")
    raise SystemExit("Portal update still pending. Recheck the stack and rerun after completion.")


def verify_activation(function, original):
    env = function["Environment"]["Variables"]
    live_env = {**env, "PORTAL_STAGE": "live"}
    live_config = {**original, "stage": "live"}
    # AWS can still return pre-switch values immediately after a successful write.
    # Retry only reads, and only while each result matches a known configuration.
    for delay in (0, 1, 2, 4, 8):
        if delay:
            time.sleep(delay)
        updated = aws("lambda", "get-function-configuration", "--function-name", STACK)
        require(updated["CodeSha256"] == function["CodeSha256"],
                "Portal Lambda code changed during activation. Check the deployed package.")
        variables = updated["Environment"]["Variables"]
        require(variables in (env, live_env), "Portal Lambda environment changed unexpectedly.")
        current = aws("secretsmanager", "get-secret-value", "--secret-id", env["PORTAL_SECRET_ARN"])
        config = json.loads(current["SecretString"])
        require(config in (original, live_config), "Portal secret changed unexpectedly during activation.")
        pending = []
        if variables != live_env:
            pending.append("Lambda PORTAL_STAGE")
        if config != live_config:
            pending.append("portal secret stage")
        if not pending:
            return
    raise SystemExit("Still waiting for live settings in " + " and ".join(pending)
                     + ". Recheck without --apply before retrying.")


def main(apply):
    account = aws("sts", "get-caller-identity")["Account"]
    params = stack()
    skill = params["SkillId"]
    endpoint = "arn:aws:lambda:eu-west-1:" + account + ":function:velux-production"
    require(params["EncryptionStage"] == "production" and params["SkillStage"] in ("development", "live"),
            "Unexpected portal configuration.")
    verify_published(skill, endpoint)
    function = aws("lambda", "get-function-configuration", "--function-name", STACK)
    env = function["Environment"]["Variables"]
    require(env["PORTAL_SKILL_ID"] == skill and env["PORTAL_STAGE"] == params["SkillStage"]
            and env["STAGE"] == "production", "Portal settings differ from CloudFormation.")
    arn = env["PORTAL_SECRET_ARN"]
    secret = aws("secretsmanager", "get-secret-value", "--secret-id", arn)
    config = json.loads(secret["SecretString"])
    require(config["skillId"] == skill and config["stage"] in ("development", "live")
            and arn != params["ConfigArn"], "Unexpected website credentials.")
    if config["stage"] == params["SkillStage"] == "live":
        print("Website linking already uses the live production skill.")
        return
    if not apply:
        print("Live production skill verified. Use --apply to switch website linking.")
        return
    if params["SkillStage"] != "live":
        change_stage(params)
    require(stack()["SkillStage"] == "live", "CloudFormation did not switch the website stage.")
    if config["stage"] != "live":
        current = aws("secretsmanager", "get-secret-value", "--secret-id", arn)
        require(current["VersionId"] == secret["VersionId"], "Credentials changed. Rerun to read the new version.")
        aws("secretsmanager", "put-secret-value", "--secret-id", arn,
            "--secret-string", "file:///dev/stdin", payload={**config, "stage": "live"})
    verify_activation(function, config)
    print("Portal stage and credentials verified live. Allow two minutes for cached sessions to expire.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="Update only the website stage and its portal secret.")
    main(parser.parse_args().apply)
