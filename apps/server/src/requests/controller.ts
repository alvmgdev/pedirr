import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import { ApiProperty, ApiTags } from "@nestjs/swagger";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from "class-validator";
import { Type } from "class-transformer";
import { RequestStatus } from "@prisma/client";
import { Admin, AuthRequest, AuthService } from "../auth";
import { RequestsService } from "./service";
import { WaitingRequests } from "./waiting";

export class RequestTargetQuery {
  @ApiProperty({ enum: ["season", "event"] }) @IsIn(["season", "event"]) kind!: "season" | "event";
  @ApiProperty() @Matches(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/) identifier!: string;
}
export class CreateRequest extends RequestTargetQuery {
  @ApiProperty({
    required: false,
    type: [String],
    description:
      "Event parts to request (names from GET /requests/parts). Omit for the whole event.",
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  parts?: string[];
  @ApiProperty({
    required: false,
    maxLength: 300,
    description: "The content's name, shown to its owner if the request has to wait for Hub.",
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @MaxLength(300)
  title?: string;
}
export class RequestList {
  @ApiProperty({ required: false, default: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  page = 1;
  @ApiProperty({ required: false, enum: Object.values(RequestStatus) })
  @ValidateIf((_, v) => v !== undefined)
  @IsIn(Object.values(RequestStatus))
  status?: RequestStatus;
  @ApiProperty({ required: false, enum: ["true", "false"] })
  @ValidateIf((_, v) => v !== undefined)
  @IsIn(["true", "false"])
  mine?: string;
  @ApiProperty({
    required: false,
    description:
      'Platform administrators only: requests followed by this environment, "platform" or a reseller\'s ID. Ignored for everyone else.',
  })
  @ValidateIf((_, value) => value !== undefined && value !== "")
  @Matches(/^(platform|[0-9a-f-]{36})$/)
  environment?: string;
  @ApiProperty({ required: false, description: "Part of the title, in any case." })
  @ValidateIf((_, value) => value !== undefined && value !== "")
  @MaxLength(200)
  q?: string;
  @ApiProperty({
    required: false,
    enum: ["desc", "asc"],
    default: "desc",
    description: "Newest (desc) or oldest (asc) first.",
  })
  @ValidateIf((_, value) => value !== undefined && value !== "")
  @IsIn(["desc", "asc"])
  order?: "desc" | "asc";
}
export class ReviewRequest {
  @ApiProperty({ enum: ["approve", "reject"] }) @IsIn(["approve", "reject"]) decision!:
    "approve" | "reject";
  @ApiProperty({ minimum: 0 }) @IsInt() @Min(0) @Max(2147483646) version!: number;
  @ApiProperty({ required: false, maxLength: 1000 })
  @ValidateIf((_, v) => v !== undefined)
  @IsString()
  @MaxLength(1000)
  reason?: string;
}
@ApiTags("Requests")
@Controller("requests")
export class RequestsController {
  constructor(
    private readonly requests: RequestsService,
    private readonly auth: AuthService,
    private readonly waiting: WaitingRequests,
  ) {}
  @Post() create(@Body() input: CreateRequest, @Req() req: AuthRequest) {
    return this.waiting.submit(input, req.viewer!);
  }
  @Get() list(@Query() query: RequestList, @Req() req: AuthRequest) {
    return this.requests.list(req.viewer!, query.page, query.status, query.mine === "true", {
      environment: query.environment || undefined,
      q: query.q?.trim() || undefined,
      order: query.order === "asc" ? "asc" : "desc",
    });
  }
  @Get("lookup") async lookup(@Query() query: RequestTargetQuery, @Req() req: AuthRequest) {
    await this.auth.rate(`availability:${req.viewer!.id}`, 30, 60);
    return this.requests.lookup(query, req.viewer!);
  }
  @Get("parts") async parts(@Query() query: RequestTargetQuery, @Req() req: AuthRequest) {
    await this.auth.rate(`availability:${req.viewer!.id}`, 30, 60);
    return this.requests.partOptions(query, req.viewer!);
  }
  @Get("quota") quota(@Req() req: AuthRequest) {
    return this.requests.quota(req.viewer!);
  }
  @Get("waiting") listWaiting(@Req() req: AuthRequest) {
    return this.waiting.list(req.viewer!);
  }
  @Delete("waiting/:id") cancelWaiting(
    @Param("id", ParseUUIDPipe) id: string,
    @Req() req: AuthRequest,
  ) {
    return this.waiting.cancel(req.viewer!, id);
  }
  @Get(":id") detail(@Param("id", ParseUUIDPipe) id: string, @Req() req: AuthRequest) {
    return this.requests.detail(id, req.viewer!);
  }
  @Admin() @Post(":id/review") review(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() input: ReviewRequest,
    @Req() req: AuthRequest,
  ) {
    return this.requests.moderate(id, input, req.viewer!);
  }
}
