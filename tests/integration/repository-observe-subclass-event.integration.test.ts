import { OperationKeys } from "@decaf-ts/db-decorators";
import { uses } from "@decaf-ts/decoration";
import {
  model,
  Model,
  ModelArg,
  required,
} from "@decaf-ts/decorator-validation";
import { column, pk, table } from "@decaf-ts/core";
import { NanoAdapter, NanoFlavour, NanoRepository } from "../../src";
import {
  cleanupNanoTestResources,
  createNanoTestResources,
} from "../helpers/nano";

Model.setBuilder(Model.fromModel);
jest.setTimeout(50000);

/**
 * Regression reproduction for the PTP frontend bug on the Nano backend.
 *
 * `Token` is the shared model and `TokenModel` is the UI-only subclass used by
 * the list. Both live on the same table. Only the subclass repository observes
 * events; a create through the base repository must still reach it.
 */
@uses(NanoFlavour)
@table("tst_observer_subclass_token")
@model()
class Token extends Model {
  @pk()
  id!: number;

  @column("name")
  @required()
  name!: string;

  constructor(arg?: ModelArg<Token>) {
    super(arg);
  }
}

@table("tst_observer_subclass_token")
@model()
class TokenModel extends Token {
  constructor(arg?: ModelArg<TokenModel>) {
    super(arg);
  }
}

describe("Repository.observe subclass events (Nano)", () => {
  let adapter: NanoAdapter;
  let resources: Awaited<ReturnType<typeof createNanoTestResources>>;

  beforeAll(async () => {
    resources = await createNanoTestResources("observe_subclass");
    adapter = new NanoAdapter({
      couchUser: resources.user,
      couchPassword: resources.password,
      host: resources.host,
      dbName: resources.dbName,
      protocol: resources.protocol,
    });
    await adapter.initialize();
  });

  afterAll(async () => {
    await adapter.shutdown();
    await cleanupNanoTestResources(resources);
  });

  it("notifies the subclass observer when the base model is created", async () => {
    const baseRepo = new NanoRepository(adapter, Token, true);
    const uiRepo = new NanoRepository(adapter, TokenModel, true);

    const baseMock = jest.fn();
    const uiMock = jest.fn();
    baseRepo.observe({ refresh: baseMock });
    uiRepo.observe({ refresh: uiMock });

    // Let the Nano dispatch/change feed attach before writing.
    await new Promise((resolve) => setTimeout(resolve, 500));

    const created = await baseRepo.create(
      new Token({ id: Date.now(), name: "ptp-repro" })
    );
    expect(created).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 3000));

    expect(baseMock).toHaveBeenCalled();
    expect(baseMock.mock.calls[0][1]).toBe(OperationKeys.CREATE);
    expect(uiMock).toHaveBeenCalled();
    expect(uiMock.mock.calls[0][1]).toBe(OperationKeys.CREATE);
  });
});
