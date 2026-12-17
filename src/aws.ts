import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { DecryptCommand, EncryptCommand, KMSClient } from "@aws-sdk/client-kms";
import type { Change, Kind, Purpose, Row, Store, Vault } from "./store.js";

export class DynamoStore implements Store {
  constructor(private client: DynamoDBDocumentClient, private table: string) {}

  async read<K extends Kind>(kind: K, id: string) {
    const { Item } = await this.client.send(new GetCommand({
      TableName: this.table, Key: { pk: kind + "#" + id }, ConsistentRead: true,
    }));
    return Item as Row<K> | undefined;
  }

  async commit(...changes: Change[]) {
    const TransactItems = changes.map(({ before, after }) => {
      if (before && after && before.pk !== after.pk) throw new Error("Cannot change a key");
      const conditions = before ? {
        ConditionExpression: "#v = :expected",
        ExpressionAttributeNames: { "#v": "version" },
        ExpressionAttributeValues: { ":expected": before.version },
      } : { ConditionExpression: "attribute_not_exists(pk)" };
      const common = { TableName: this.table, ...conditions };
      return after
        ? { Put: { ...common, Item: after } }
        : { Delete: { ...common, Key: { pk: before!.pk } } };
    });
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems }));
      return true;
    } catch (error) {
      if (error instanceof TransactionCanceledException &&
          error.CancellationReasons?.some(r =>
            r.Code === "ConditionalCheckFailed" || r.Code === "TransactionConflict")) return false;
      throw error;
    }
  }
}

export class KmsVault implements Vault {
  constructor(private client: KMSClient, private key: string, private stage: string) {}

  private context(purpose: Purpose, id: string) {
    return { KeyId: this.key, EncryptionContext: { stage: this.stage, purpose, id } };
  }

  async seal(purpose: Purpose, id: string, value: string) {
    const Plaintext = Buffer.from(value);
    if (Plaintext.length > 4096) throw new Error("Vault record too large");
    const result = await this.client.send(new EncryptCommand({
      ...this.context(purpose, id), Plaintext,
    }));
    return Buffer.from(result.CiphertextBlob!).toString("base64");
  }

  async open(purpose: Purpose, id: string, sealed: string) {
    const result = await this.client.send(new DecryptCommand({
      ...this.context(purpose, id), CiphertextBlob: Buffer.from(sealed, "base64"),
    }));
    return Buffer.from(result.Plaintext!).toString("utf8");
  }
}
