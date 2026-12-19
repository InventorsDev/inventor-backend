import {
  BadRequestException,
  forwardRef,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import mongoose, { type Model } from 'mongoose';
import { UserRole } from 'src/shared/interfaces';
import {
  AuditLogActions,
  LeadInvitation,
  LeadInvitationStatus,
  type LeadAssignmentPositions,
  type LeadCandidateDocument,
  type LeadInvitationDocument,
} from 'src/shared/schema';
import type { UserInviteDto } from 'src/users/dto/user-invite.dto';
import { UsersService } from 'src/users/users.service';
import { CandidateService } from './candidate.service';
import { LeadAuditService } from './lead-audit.service';

const INVITATION_EXPIRY_MS = 72 * 60 * 60 * 1000;

export interface InviteVerifyTokenResponse {
  email: string;
  valid: boolean;
  invitationId: string;
  candidateId: string;
  position: LeadAssignmentPositions;
  expiresAt: Date;
  requiresRegistration: boolean;
}

export interface AcceptLeadInvitationResponse {
  updated: boolean;
  position: LeadAssignmentPositions;
  accountActivated: boolean;
}

export interface DeclineLeadInvitationResponse {
  updated: boolean;
  position: LeadAssignmentPositions;
  invitationDeleted: boolean;
  pendingUserDeleted: boolean;
}

@Injectable()
export class LeadInvitationService {
  private readonly logger = new Logger(LeadInvitationService.name);
  constructor(
    @Inject(LeadInvitation.name)
    private readonly leadInvitationRepo: Model<LeadInvitationDocument>,
    private readonly candidateService: CandidateService,
    @Inject(forwardRef(() => UsersService))
    private readonly usersService: UsersService,
    private readonly leadAuditService: LeadAuditService,
  ) {}

  async generateInviteToken(candidateId: string): Promise<string> {
    const token = await this.generateRandomToken();
    try {
      const tokenHash = createHash('sha256').update(token).digest('hex');

      // Mongoose automatically converts valid hex string IDs into ObjectIds
      await this.leadInvitationRepo.create({
        candidate: new mongoose.Types.ObjectId(candidateId),
        tokenHash,
        expiresAt: new Date(Date.now() + INVITATION_EXPIRY_MS),
      });

      return token;
    } catch (e) {
      this.logger.error('failed to create invite entry: ', e);
      throw new InternalServerErrorException('failed to Invite Lead');
    }
  }

  private async generateRandomToken(): Promise<string> {
    return randomBytes(32).toString('hex');
  }

  async verifyToken(token: string): Promise<InviteVerifyTokenResponse> {
    const tokenHash = createHash('sha256').update(token).digest('hex');

    const invitation = await this.leadInvitationRepo
      .findOne({ tokenHash })
      .populate<{ candidate: LeadCandidateDocument }>('candidate');

    this.logger.debug('fetched data for invitation: ', invitation);

    if (!invitation || !invitation.candidate) {
      throw new BadRequestException('Invalid invitation');
    }

    if (invitation.expiresAt < new Date()) {
      throw new BadRequestException('Invitation has expired');
    }

    if (invitation.status !== LeadInvitationStatus.PENDING) {
      throw new BadRequestException('Invitation is no longer valid');
    }

    const requiresRegistration = await this.usersService.isPendingUser(
      invitation.candidate.email,
    );

    return {
      valid: true,
      email: invitation.candidate.email,
      invitationId: invitation._id.toString(),
      candidateId: invitation.candidate._id.toString(),
      position: invitation.candidate.recommendedFor,
      expiresAt: invitation.expiresAt,
      requiresRegistration,
    };
  }

  async acceptInvitation(
    token: string,
    data: UserInviteDto,
  ): Promise<AcceptLeadInvitationResponse> {
    const verifiedToken = await this.verifyToken(token);
    const now = new Date();

    let actorId: string | undefined;
    if (verifiedToken.requiresRegistration) {
      const activatedUser = await this.usersService.activatePendingUserProfile(
        verifiedToken.email,
        data,
        UserRole.USER,
      );
      actorId = activatedUser.userId;
    }

    const claimedInvitation = await this.leadInvitationRepo.findOneAndUpdate(
      {
        _id: new mongoose.Types.ObjectId(verifiedToken.invitationId),
        status: LeadInvitationStatus.PENDING,
      },
      {
        $set: {
          status: LeadInvitationStatus.ACCEPTED,
          acceptedAt: now,
        },
      },
      { new: true },
    );

    if (!claimedInvitation) {
      throw new BadRequestException('Invitation is no longer valid');
    }

    const updated =
      await this.candidateService.markCandidateInvitationAccepted(
        verifiedToken.candidateId,
        now,
      );

    if (actorId) {
      try {
        await this.leadAuditService.createLog({
          candidateId: verifiedToken.candidateId,
          actorId,
          action: AuditLogActions.INVITATION_ACCEPTED,
          createdAt: now,
        });
      } catch (err) {
        this.logger.error('failed to write invitation accepted audit log', err);
      }
    }

    return {
      updated,
      position: verifiedToken.position,
      accountActivated: verifiedToken.requiresRegistration,
    };
  }

  async declineInvitation(
    token: string,
  ): Promise<DeclineLeadInvitationResponse> {
    const verifiedToken = await this.verifyToken(token);

    const deleteResult = await this.leadInvitationRepo.deleteOne({
      _id: new mongoose.Types.ObjectId(verifiedToken.invitationId),
      status: LeadInvitationStatus.PENDING,
    });

    if (deleteResult.deletedCount === 0) {
      throw new BadRequestException('Invitation is no longer valid');
    }

    const updated =
      await this.candidateService.markCandidateInvitationDeclined(
        verifiedToken.candidateId,
      );

    const pendingUserDeleted = await this.usersService.deletePendingUser(
      verifiedToken.email,
    );

    return {
      updated,
      position: verifiedToken.position,
      invitationDeleted: true,
      pendingUserDeleted,
    };
  }
}
