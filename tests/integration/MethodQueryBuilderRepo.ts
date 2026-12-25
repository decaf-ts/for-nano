import {
  maxlength,
  min,
  minlength,
  model,
  ModelArg,
  required,
} from "@decaf-ts/decorator-validation";
import {
  Adapter,
  BaseModel,
  column,
  index,
  OrderBySelector,
  OrderDirection,
  pk,
  query,
  Repository,
  repository,
  table,
  UnsupportedError,
} from "@decaf-ts/core";
import { uses } from "@decaf-ts/decoration";
/* eslint-disable @typescript-eslint/no-unused-vars */

export type AnyAdapter = Adapter<any, any, any, any>;
let adapter: AnyAdapter;

Adapter.setCurrent("nano");

@uses("nano")
@table("test_user_model")
@model()
export class TestUserModel extends BaseModel {
  @pk()
  id!: string;

  @column("name")
  @index([OrderDirection.ASC, OrderDirection.DSC])
  @required()
  name!: string;

  @column("nif")
  @index([OrderDirection.DSC, OrderDirection.ASC])
  // @unique()
  @minlength(9)
  @maxlength(9)
  @required()
  nif!: string;

  @column("age")
  @index([OrderDirection.DSC, OrderDirection.ASC])
  @min(20)
  @required()
  age!: number;

  @column("country")
  @index([OrderDirection.DSC, OrderDirection.ASC])
  // @unique()
  @minlength(2)
  @maxlength(2)
  @required()
  country!: string;

  @column("state")
  @index([OrderDirection.DSC, OrderDirection.ASC])
  // @unique()
  @minlength(2)
  @maxlength(2)
  @required()
  state!: string;

  @column("active")
  @index([OrderDirection.DSC, OrderDirection.ASC])
  @required()
  active!: boolean;

  @column("nickname")
  nickname?: string;

  constructor(arg?: ModelArg<TestUserModel>) {
    super(arg);
  }
}

@repository(TestUserModel)
export class MethodQueryBuilderRepo extends Repository<TestUserModel, any> {
  constructor() {
    super(adapter, TestUserModel);
  }

  init() {
    const data = [
      // "John Smith",
      // "Johnathan M. Smith",
      "John Smith",
      "Johnathan Smith",
      "Emily Johnson",
      "Michael Brown",
      "Sarah Davis",
      "David Wilson",
      "Emma Miller",
      "Daniel Taylor",
      "Olivia Anderson",
      "David Smith",
    ].map((name, idx) => {
      return new TestUserModel({
        id: (idx + 1).toString(),
        name,
        country: name.slice(-2).toUpperCase(),
        state: name.slice(0, 2).toUpperCase(),
        nif: Math.random().toString().slice(2, 11),
        age: 20 + idx * 2,
        active: idx % 3 === 0,
      });
    });
    return Repository.forModel(TestUserModel).createAll(data);
  }

  @query()
  findByName(
    name: string,
    orderBy?: OrderBySelector<any>[],
    limit?: number,
    offset?: number
  ): Promise<TestUserModel[]> {
    throw new UnsupportedError(`Method overridden by @query decorator.`);
  }

  @query()
  existsByName(
    name: string,
    orderBy?: OrderBySelector<any>[],
    limit?: number,
    offset?: number
  ): Promise<boolean> {
    throw new UnsupportedError(`Method overridden by @query decorator.`);
  }

  @query()
  existsByNameAndCountry(
    name: string,
    country: string,
    orderBy?: OrderBySelector<any>[],
    limit?: number,
    offset?: number
  ): Promise<boolean> {
    throw new UnsupportedError(`Method overridden by @query decorator.`);
  }

  @query()
  existsByNickname(
    nickname: string,
    orderBy?: OrderBySelector<any>[],
    limit?: number,
    offset?: number
  ): Promise<boolean> {
    throw new UnsupportedError(`Method overridden by @query decorator.`);
  }

  @query()
  findByCountryDiff(
    country: string,
    orderBy?: OrderBySelector<any>[],
    limit?: number,
    offset?: number
  ): Promise<TestUserModel[]> {
    throw new UnsupportedError(`Method overridden by @query decorator.`);
  }

  @query()
  findByAgeGreaterThanAndAgeLessThan(
    age1: number,
    age2: number,
    orderBy?: OrderBySelector<any>[],
    limit?: number,
    offset?: number
  ): Promise<TestUserModel[]> {
    throw new UnsupportedError(`Method overridden by @query decorator.`);
  }

  @query()
  findByAgeGreaterThanEqualAndAgeLessThanEqual(
    age1: number,
    age2: number,
    orderBy?: OrderBySelector<any>[],
    limit?: number,
    offset?: number
  ): Promise<TestUserModel[]> {
    throw new UnsupportedError(`Method overridden by @query decorator.`);
  }

  @query()
  findByAgeBetween(
    age1: number,
    age2: number,
    orderBy?: OrderBySelector<any>[],
    limit?: number,
    offset?: number
  ): Promise<TestUserModel[]> {
    throw new UnsupportedError(`Method overridden by @query decorator.`);
  }

  @query()
  async findByActive(
    active: boolean,
    orderBy?: OrderBySelector<any>[],
    limit?: number,
    offset?: number
  ): Promise<TestUserModel[]> {
    throw new UnsupportedError(`Method overridden by @query decorator.`);
  }

  @query()
  findByCountryIn(
    countries: string[],
    orderBy?: OrderBySelector<any>[],
    limit?: number,
    offset?: number
  ): Promise<TestUserModel[]> {
    throw new UnsupportedError(`Method overridden by @query decorator.`);
  }

  @query()
  findByNameEqualsOrAgeGreaterThan(
    name: string,
    age: number,
    orderBy?: OrderBySelector<any>[],
    limit?: number,
    offset?: number
  ): Promise<TestUserModel[]> {
    throw new UnsupportedError(`Method overridden by @query decorator.`);
  }

  @query()
  findByNameMatches(
    name: string,
    orderBy?: OrderBySelector<any>[],
    limit?: number,
    offset?: number
  ): Promise<TestUserModel[]> {
    throw new UnsupportedError(`Method overridden by @query decorator.`);
  }

  @query()
  findByActiveOrderByName(
    active: boolean,
    orderBy?: OrderBySelector<any>[],
    limit?: number,
    offset?: number
  ): Promise<TestUserModel[]> {
    throw new UnsupportedError(`Method overridden by @query decorator.`);
  }

  @query()
  findByActiveThenSelectNameAndAge(
    active: boolean,
    orderBy?: OrderBySelector<any>[],
    limit?: number,
    offset?: number
  ): Promise<TestUserModel[]> {
    throw new UnsupportedError(`Method overridden by @query decorator.`);
  }

  @query({
    allowOffset: false,
    allowLimit: false,
    allowOrderBy: false,
    throws: true,
  })
  findByAgeGreaterThanThenThrows(
    age: number,
    orderBy?: OrderBySelector<any>[],
    limit?: number,
    offset?: number
  ): Promise<TestUserModel[]> {
    throw new UnsupportedError(`Method overridden by @query decorator.`);
  }
}

export async function getRepo(setAdapter: AnyAdapter) {
  adapter = setAdapter;
  await adapter["index"](TestUserModel);
  return new MethodQueryBuilderRepo();
}
